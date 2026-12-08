import json
from collections import defaultdict, deque

from .comparison import impact_roots
from .query import DEFAULT_KINDS
from .store import dump

RULE_VERSION = 1
IMPACT_DEPTH = 2
IMPACT_SITE_LIMIT = 10_000
SIDES = ("old", "new")
SYMBOL_RULES = {
    "direct_impl": ({"body", "contract", "relations"}, {"body_changed", "contract_changed"}),
    "contract": ({"contract"}, {"contract_changed"}),
    "boundary": ({"relations"}, set()),
    "test": ({"body", "contract"}, {"body_changed", "contract_changed"}),
}


def evidence_ref(snapshot, ident, kind, anchor, path, span, blocked):
    return {"snapshotId": snapshot, "evidenceId": ident, "anchorKind": kind,
            "anchorId": anchor, "path": path, "range": span,
            "availability": "blocked" if blocked else "available"}


def _reason(code, old, new, *, kind="evidence", change_id=None, side=None, depth=None,
            impact=False, missing=None, dimension=None):
    return {"ruleCode": code, "objectKind": kind, "changeId": change_id,
            "old": old, "new": new, "side": side or ("both" if old and new else "old" if old else "new"),
            "depth": depth, "impactAvailable": impact, "missingReason": missing, "unknownDimension": dimension}


class RecallPair:
    def __init__(self, db, pair, comparison):
        self.db, self.pair = db, pair
        self.graph = comparison.graph if comparison else None
        self.refs = {}
        self.caller_matches = {}
        self.edge_roots = (defaultdict(list), defaultdict(list))
        self.moved_files = {}
        if comparison:
            self.moved_files = {row["old"]["path"]: row for row in comparison.rows["files"].values()
                                if row["change"] == "moved"}
            for ident in sorted(self.graph.semantic_edge_changes):
                if roots := impact_roots("edge", self.graph.edges[ident]):
                    for side, root in enumerate(roots):
                        if root is not None:
                            self.edge_roots[side][root].append(ident)

    def _ref(self, ref, kind):
        if ref is None:
            return None
        ident = ref[f"{kind}Id"]
        index = ref["snapshotId"], kind, ident
        if index not in self.refs:
            (blocked,) = self.db.execute("""
                SELECT blocked_rule IS NOT NULL FROM evidence WHERE snapshot_id=? AND id=?
            """, (ref["snapshotId"], ref["evidenceId"])).fetchone()
            self.refs[index] = evidence_ref(ref["snapshotId"], ref["evidenceId"], kind, ident,
                                            ref["path"], ref["range"], blocked)
        return self.refs[index]

    def _site_refs(self, row, object_kind="site"):
        if object_kind == "observation":
            return tuple(self._ref(row[side]["site"], "site") if row[side] else None for side in SIDES)
        return tuple(self._ref(row[f"{side}Site"], "site") for side in SIDES)

    def _paired_refs(self, side, site):
        other = self.graph.paired[side].get(site.id)
        refs = (self._ref(site.ref, "site"), self._ref(other.ref, "site") if other else None)
        return refs if side == 0 else refs[::-1]

    @staticmethod
    def _identity(row, source):
        status = {"deleted": "deleted", "ambiguous": "ambiguous"}.get(row["matchStatus"], "unmapped")
        dimension = next(iter(row["unknownDimensions"]), None)
        detail = row["reason"] or status
        code = (detail if detail in ("missing_features", "incompatible_features", "insufficient_coverage")
                else "unmapped_symbol" if status == "unmapped" else status)
        return status, _reason(code, source, None, kind="symbol", change_id=row["changeId"],
                               missing=detail, dimension=dimension)

    def _symbol(self, role, source):
        graph = self.graph
        owner = source["anchorId"]
        row = graph.alignment.row(0, owner)
        if row["matchStatus"] != "matched":
            status, reason = self._identity(row, source)
            return None, status, [reason], None
        target = self._ref(row["new"], "symbol")
        owners = owner, target["anchorId"]
        dimensions, changes = SYMBOL_RULES[role]
        reasons = []
        for unknown in row["unknownDimensions"]:
            if unknown["dimension"] in dimensions:
                reasons.append(_reason(unknown["reason"], source, target, kind="symbol", change_id=row["changeId"],
                                       missing=unknown["reason"], dimension=unknown))
        for change in row["changes"]:
            if change in changes:
                reasons.append(_reason(change, source, target, kind="symbol", change_id=row["changeId"],
                                       impact=impact_roots("symbol", row) is not None))
        if "relations" in dimensions:
            related = list(self._owned_changes(owners))
            if not any(reason["objectKind"] == "edge" for reason in related) and "relations_changed" in row["changes"]:
                related.append(_reason("relations_changed", source, target, kind="symbol", change_id=row["changeId"],
                                       impact=impact_roots("symbol", row) is not None))
            reasons.extend(related)
        return target, "aligned", reasons, owners

    def _owned_changes(self, owners):
        graph = self.graph
        for side, owner in enumerate(owners):
            for site in graph.outgoing[side].get(owner, ()):
                observation = graph.observation_for(side, site)
                if observation and observation["change"] != "uncertain":
                    yield _reason("observation_changed", *self._site_refs(observation, "observation"),
                                  kind="observation", change_id=observation["changeId"])
                if site.target is None:
                    continue
                occurrence = graph.by_site[side][site.id]
                status = occurrence["siteStatus"]
                if status not in ("added", "removed"):
                    continue
                edge = graph.edge_for(side, site)
                if edge["changeId"] in graph.semantic_edge_changes:
                    yield _reason(f"edge_{status}", *self._site_refs(occurrence), kind="edge",
                                  change_id=edge["changeId"], impact=impact_roots("edge", edge) is not None)

    def _site(self, source):
        graph = self.graph
        ident = source["anchorId"]
        (owner,) = self.db.execute("SELECT source_id FROM sites WHERE snapshot_id=? AND id=?",
                                   (self.pair.base, ident)).fetchone()
        owner_row = graph.alignment.row(0, owner)
        if owner_row["matchStatus"] != "matched":
            status, reason = self._identity(owner_row, source)
            return None, status, [reason], None
        before = next(site for site in graph.outgoing[0][owner] if site.id == ident)
        after = graph.paired[0].get(ident)
        observation = graph.observation_for(0, before)
        occurrence = graph.by_site[0].get(ident)
        if after and graph.paired[1].get(after.id) is not before:
            after = None
        if after is None:
            ambiguous = ident in graph.uncertain_sites[0] and not graph.alignment.problem
            kind, change_id = self._site_change_ref(observation, occurrence)
            return None, "ambiguous" if ambiguous else "unmapped", [_reason(
                "ambiguous" if ambiguous else "unmapped_site", source, None, kind=kind, change_id=change_id,
                missing=graph.alignment.problem or ("uncertain_site" if ambiguous else "unmapped_site"),
            )], None
        target = self._ref(after.ref, "site")
        aligned_targets = graph.alignment.by_side
        target_ids = aligned_targets[0].get(before.target), aligned_targets[1].get(after.target)
        uncertain_target = any(site.target and graph.alignment.uncertain(side, site.target)
                               for side, site in enumerate((before, after)))
        reasons = []
        if observation:
            problem = "uncertain_site" if observation["change"] == "uncertain" else None
            reasons.append(_reason(problem or "observation_changed", source, target, kind="observation",
                                   change_id=observation["changeId"], missing=problem))
        problem = ("program_conflict" if before.conflict or after.conflict else
                   "uncertain_match" if uncertain_target else None)
        if problem:
            kind, change_id = self._site_change_ref(observation, occurrence)
            reasons.append(_reason(problem, source, target, kind=kind, change_id=change_id, missing=problem))
        elif not observation and (target_ids[0] != target_ids[1] or
                                  (before.syntax and after.syntax and before.syntax != after.syntax)):
            kind, change_id = self._site_change_ref(None, occurrence or graph.by_site[1].get(after.id))
            reasons.append(_reason("site_changed", source, target, kind=kind, change_id=change_id))
        return target, "aligned", reasons, (owner, after.source)

    @staticmethod
    def _site_change_ref(observation, occurrence):
        if observation:
            return "observation", observation["changeId"]
        if occurrence and occurrence["siteStatus"] != "unchanged":
            return "site", occurrence["id"]
        return "evidence", None

    def _caller_changes(self, side, owner):
        index = side, owner
        if index not in self.caller_matches:
            self.caller_matches[index] = self._walk(side, owner)
        return self.caller_matches[index]

    def _walk(self, side, owner):
        # Follow the same static relationships as the impact graph in the
        # opposite direction, before that graph applies its display limits.
        graph = self.graph
        seen = {owner}
        pending = deque([(owner, 0, None)])
        reasons = []
        inspected = 0
        truncated = False
        while pending:
            node, depth, witness = pending.popleft()
            if witness is not None:
                symbol = graph.alignment.row(side, node)
                roots = [("edge", ident) for ident in self.edge_roots[side].get(node, ())]
                if impact_roots("symbol", symbol):
                    roots.append(("symbol", symbol["changeId"]))
                for kind, ident in roots:
                    reasons.append(_reason("static_impact", *self._paired_refs(side, witness),
                                           kind=kind, change_id=ident, side=SIDES[side], depth=depth, impact=True))
            if depth == IMPACT_DEPTH or truncated:
                continue
            for site in graph.outgoing[side].get(node, ()):
                if site.target is None or site.kind not in DEFAULT_KINDS:
                    continue
                inspected += 1
                if inspected > IMPACT_SITE_LIMIT:
                    # Keep the roots of nodes already discovered.
                    truncated = True
                    break
                if site.target not in seen:
                    pending.append((site.target, depth + 1, witness or site))
                    seen.add(site.target)
        return reasons, truncated

    def evaluate(self, version, bindings):
        mapped = []
        unique = {}
        target_keys = set()
        for binding in bindings:
            role, source = binding["role"], binding["evidence"]
            if not self.graph:
                target, status, reasons, owners = source, "exact", [], None
            elif source["anchorKind"] == "symbol":
                target, status, reasons, owners = self._symbol(role, source)
            else:
                target, status, reasons, owners = self._site(source)
            mapped.append({"role": role, "source": source, "target": target, "mappingStatus": status})
            if source["availability"] == "blocked" or (target and target["availability"] == "blocked"):
                reasons.append(_reason("blocked", source, target, missing="blocked"))
            if target:
                target_key = role, target["evidenceId"]
                if target_key in target_keys:
                    reasons.append(_reason("ambiguous", source, target, missing="duplicate_target"))
                target_keys.add(target_key)
            if owners:
                move = self.moved_files.get(source["path"])
                if move and move["new"]["path"] == target["path"]:
                    reasons.append(_reason("file_moved", source, target, kind="file", change_id=move["changeId"]))
                for side, owner in enumerate(owners):
                    hits, truncated = self._caller_changes(side, owner)
                    reasons.extend(hits)
                    if truncated:
                        reasons.append(_reason("truncated", source, target, side=SIDES[side], missing="truncated"))
            for reason in reasons:
                complete = {"base": self.pair.base, "head": self.pair.head, "ruleVersion": RULE_VERSION,
                            "role": role, "claimVersionId": version, **reason}
                unique[dump(complete)] = complete
        reasons = sorted(unique.values(), key=lambda row: (row["role"], row["ruleCode"], row["changeId"] or "",
                                                           row["side"], row["depth"] or 0, dump(row)))
        if any(reason["missingReason"] is not None for reason in reasons):
            status = "insufficient_evidence"
        else:
            status = "potentially_stale" if reasons else "valid"
        return mapped, reasons, status
