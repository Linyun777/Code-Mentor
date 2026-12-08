import json
from collections import Counter, defaultdict, deque
from dataclasses import dataclass
from itertools import batched

from .evolution import Alignment, _groups
from .query import DEFAULT_KINDS, MAX_EDGES, MAX_NODES, _placeholders


@dataclass(frozen=True, slots=True)
class Site:
    ref: dict
    source: str
    target: str | None
    expression: str | None
    role: str | None
    conflict: bool

    @property
    def id(self):
        return self.ref["siteId"]

    @property
    def kind(self):
        return self.ref["kind"]

    @property
    def syntax(self):
        return (self.kind, self.expression, self.role) if self.expression is not None else None

    @property
    def position(self):
        span = self.ref["range"]
        return self.kind, span["startOffset"], span["endOffset"]


def _read_sites(db, facts):
    for row in db.execute("""
        SELECT s.*, e.span, f.expression_hash, f.syntax_role FROM sites s
        JOIN evidence e ON e.snapshot_id=s.snapshot_id AND e.id=s.evidence_id
        LEFT JOIN site_features f ON f.snapshot_id=s.snapshot_id AND f.site_id=s.id
        WHERE s.snapshot_id=? ORDER BY s.id
    """, (facts.id,)):
        yield Site({"snapshotId": facts.id, "siteId": row["id"], "path": row["path"],
                    "range": json.loads(row["span"]), "evidenceId": row["evidence_id"], "kind": row["kind"]},
                   row["source_id"], row["target_id"] if not row["conflict"] else None,
                   row["expression_hash"] if facts.current_features else None,
                   row["syntax_role"] if facts.current_features else None, bool(row["conflict"]))


def _align_sites(alignment, outgoing):
    paired = ({}, {})
    uncertain = (set(), set())

    def connect(a, b):
        paired[0][a.id] = b
        paired[1][b.id] = a

    for row in alignment.rows.values():
        a, b = row["old"], row["new"]
        if a is None or b is None:
            continue
        before, after = outgoing[0].get(a["symbolId"], []), outgoing[1].get(b["symbolId"], [])
        if not before or not after:
            continue
        if alignment.old.indexed[a["path"]] == alignment.new.indexed[b["path"]]:
            locations = {site.position: site for site in after}
            for site in before:
                if (other := locations.get(site.position)) is not None:
                    connect(site, other)
        first = _groups((site for site in before if site.id not in paired[0]), lambda site: site.syntax)
        second = _groups((site for site in after if site.id not in paired[1]), lambda site: site.syntax)
        for signature in first.keys() & second.keys():
            aa, bb = first[signature], second[signature]
            if len(aa) == len(bb) == 1:
                connect(aa[0], bb[0])

        for signature in (lambda s: (s.kind, s.role), lambda s: (s.kind, s.expression)):
            first = _groups((site for site in before if site.id not in paired[0]), signature)
            second = _groups((site for site in after if site.id not in paired[1]), signature)
            for clue in first.keys() & second.keys():
                uncertain[0].update(site.id for site in first[clue])
                uncertain[1].update(site.id for site in second[clue])
        if alignment.problem:
            first = _groups((site for site in before if site.id not in paired[0]), lambda s: s.kind)
            second = _groups((site for site in after if site.id not in paired[1]), lambda s: s.kind)
            for kind in first.keys() & second.keys():
                uncertain[0].update(site.id for site in first[kind])
                uncertain[1].update(site.id for site in second[kind])
    return paired, uncertain


def _programs(db, facts, sites):
    programs = defaultdict(list)
    for batch in batched(sorted(sites), 500):
        for ident, program, detail in db.execute(f"""
            SELECT site_id, program_id, detail FROM observations
            WHERE snapshot_id=? AND site_id IN ({_placeholders(batch)}) ORDER BY site_id, program_id
        """, (facts.id, *batch)):
            programs[ident].append((program, json.loads(detail)))
    return programs


class GraphDelta:
    def __init__(self, db, alignment: Alignment):
        self.alignment = alignment
        self.facts = alignment.old, alignment.new
        self.edges = {}
        self.observations = {}
        self.sites = {}
        self.by_site = ({}, {})
        self.incoming = (defaultdict(list), defaultdict(list))
        self.semantic_edge_changes = set()
        self.outgoing = tuple(_groups(_read_sites(db, facts), lambda site: site.source) for facts in self.facts)
        self.paired, self.uncertain_sites = _align_sites(alignment, self.outgoing)
        groups = (defaultdict(list), defaultdict(list))
        nonstatic = ({}, {})
        for side in (0, 1):
            nodes = alignment.by_side[side]
            for sites in self.outgoing[side].values():
                for site in sites:
                    if site.target is None:
                        nonstatic[side][site.id] = site
                    else:
                        groups[side][nodes[site.source], nodes[site.target], site.kind].append(site)
                        if site.kind in DEFAULT_KINDS:
                            self.incoming[side][site.target].append(site)
        for endpoints in groups[0].keys() | groups[1].keys():
            before, after = groups[0][endpoints], groups[1][endpoints]
            self._edge(endpoints, before, after, self.paired[0], self.uncertain_sites)
        observation_changes = self._observations(db, nonstatic, self.paired, self.uncertain_sites)
        self._symbol_relations(self.outgoing, self.paired, observation_changes)

    def _edge(self, endpoints, before, after, pairs, uncertain):
        base = self.alignment
        old, new = next(iter(before), None), next(iter(after), None)
        unknown_endpoint = any(base.uncertain(side, ident)
                               for side, site in enumerate((old, new)) if site is not None
                               for ident in (site.source, site.target))
        remaining = {site.id: site for site in after}
        sites = []
        unpaired = False
        syntax_changed = False
        for site in before:
            other = pairs.get(site.id)
            partner = remaining.pop(other.id, None) if other else None
            if partner:
                shifted = site.ref["path"] != partner.ref["path"] or site.ref["range"] != partner.ref["range"]
                edited = site.syntax is not None and partner.syntax is not None and site.syntax != partner.syntax
                syntax_changed |= edited
                status = "site_changed" if shifted or edited else "unchanged"
            else:
                unpaired = True
                status = "uncertain" if after and site.id in uncertain[0] else "removed"
            sites.append(self._site(site, partner, "uncertain" if unknown_endpoint else status))
        for site in remaining.values():
            status = "uncertain" if unknown_endpoint or (before and site.id in uncertain[1]) else "added"
            sites.append(self._site(None, site, status))
        reasons = None
        if unknown_endpoint:
            change, reasons = "uncertain", "uncertain_match"
        elif not before or not after:
            change = "removed" if before else "added"
        elif len(before) != len(after):
            change = "site_changed"
        elif not unpaired and not remaining:
            change = "site_changed" if any(site["siteStatus"] == "site_changed" for site in sites) else "unchanged"
        elif base.problem:
            change, reasons = "uncertain", base.problem
        elif Counter(site.syntax for site in before) != Counter(site.syntax for site in after):
            change = "site_changed"
        else:
            change, reasons = "uncertain", "uncertain_site"
        ident = base.pair.id("edge", *endpoints)
        if change in ("added", "removed") or (change == "site_changed" and (
            syntax_changed or len(before) != len(after)
            or any(site["siteStatus"] in ("added", "removed") for site in sites)
        )):
            self.semantic_edge_changes.add(ident)
        sites.sort(key=lambda site: site["id"])
        self.sites[ident] = sites
        self.edges[ident] = {
            "changeId": ident, "change": change, "kind": endpoints[2], "reason": reasons,
            "old": self._endpoints(0, old), "new": self._endpoints(1, new),
            "oldCount": len(before), "newCount": len(after),
            "preview": {name: sites[0][name] for name in ("oldSite", "newSite")},
        }

    def edge_for(self, side, site):
        nodes = self.alignment.by_side[side]
        return self.edges[self.alignment.pair.id("edge", nodes[site.source], nodes[site.target], site.kind)]

    def observation_for(self, side, site):
        other = self.paired[side].get(site.id)
        ids = (site.id, other.id if other else None)
        return self.observations.get(self.alignment.pair.id("observation", *(ids if side == 0 else ids[::-1])))

    def _site(self, old, new, status):
        row = {"id": self.alignment.pair.id("site", old.id if old else None, new.id if new else None),
               "siteStatus": status, "oldSite": old.ref if old else None, "newSite": new.ref if new else None}
        for side, site in enumerate((old, new)):
            if site:
                self.by_site[side][site.id] = row
        return row

    def _endpoints(self, side, site):
        if not site:
            return None
        symbols = self.facts[side].symbols
        return {"source": symbols[site.source].ref, "target": symbols[site.target].ref}

    def _observations(self, db, nonstatic, paired, uncertain):
        candidates = [{**nonstatic[0]}, {**nonstatic[1]}]
        for side in (0, 1):
            for ident in nonstatic[side]:
                if (other := paired[side].get(ident)) is not None:
                    candidates[1 - side][other.id] = other
        programs = [_programs(db, facts, candidates[side]) for side, facts in enumerate(self.facts)]
        changes = defaultdict(set)

        def add(old, new, change):
            source = self.alignment.by_side[0][old.source] if old else self.alignment.by_side[1][new.source]
            ident = self.alignment.pair.id("observation", old.id if old else None, new.id if new else None)
            self.observations[ident] = {
                "changeId": ident, "symbolChangeId": source, "change": change,
                "old": self._interpretation(0, old, programs[0][old.id]) if old else None,
                "new": self._interpretation(1, new, programs[1][new.id]) if new else None,
            }
            changes[source].add(change)

        for site in candidates[0].values():
            other = paired[0].get(site.id)
            if other:
                a, a_unknown = self._normalized(0, programs[0][site.id])
                b, b_unknown = self._normalized(1, programs[1][other.id])
                if a != b:
                    uncertain_targets = (a_unknown or b_unknown) and self._resolution(site, programs[0][site.id]) == self._resolution(
                        other, programs[1][other.id],
                    )
                    add(site, other, "uncertain" if uncertain_targets else "changed")
            else:
                unknown = site.id in uncertain[0] or self.alignment.uncertain(0, site.source)
                add(site, None, "uncertain" if unknown else "removed")
        for site in candidates[1].values():
            if site.id not in paired[1]:
                unknown = site.id in uncertain[1] or self.alignment.uncertain(1, site.source)
                add(None, site, "uncertain" if unknown else "added")
        return changes

    def _normalized(self, side, programs):
        normalized = []
        unknown = False
        for program, detail in programs:
            target = detail["targetId"]
            candidates = detail["candidateSymbolIds"]
            unknown |= any(self.alignment.uncertain(side, ident) for ident in candidates + ([target] if target else []))
            ids = self.alignment.by_side[side]
            normalized.append((program, detail["resolution"], detail["reason"], ids.get(target),
                               tuple(sorted(ids[ident] for ident in candidates)), detail["externalPackage"],
                               detail["declarationLabel"]))
        return normalized, unknown

    @staticmethod
    def _resolution(site, programs):
        return "unknown" if site.conflict else programs[0][1]["resolution"]

    def _interpretation(self, side, site, programs):
        symbols = self.facts[side].symbols
        return {"site": site.ref, "resolution": self._resolution(site, programs),
                "reason": "conflict" if site.conflict else programs[0][1]["reason"],
                "programObservations": [{
                    "programId": program, "resolution": detail["resolution"], "reason": detail["reason"],
                    "target": symbols[detail["targetId"]].ref if detail["targetId"] else None,
                    "candidates": [symbols[ident].ref for ident in detail["candidateSymbolIds"]],
                    "externalPackage": detail["externalPackage"], "declarationLabel": detail["declarationLabel"],
                } for program, detail in programs]}

    def _symbol_relations(self, outgoing, paired, observation_changes):
        for ident, row in self.alignment.rows.items():
            if row["matchStatus"] != "matched":
                continue
            a, b = row["old"], row["new"]
            same_bytes = self.facts[0].indexed[a["path"]] == self.facts[1].indexed[b["path"]]
            fingerprints = (Counter(), Counter())
            unknown = None
            for side, symbol in enumerate((a, b)):
                for site in outgoing[side].get(symbol["symbolId"], []):
                    if site.target is None:
                        continue
                    other = paired[side].get(site.id)
                    if other is not None and other.target is None:
                        # Same call syntax with a different resolution is reported in observations.
                        continue
                    if self.alignment.uncertain(side, site.target):
                        unknown = "uncertain_match"
                        continue
                    fingerprints[side][site.kind, self.alignment.by_side[side][site.target],
                                       None if self.alignment.problem else site.syntax] += 1
                    if self.alignment.problem and not same_bytes:
                        unknown = self.alignment.problem
            if fingerprints[0] != fingerprints[1]:
                row["changes"].append("relations_changed")
            observations = observation_changes.get(ident)
            if observations and "uncertain" in observations and unknown is None:
                unknown = self.alignment.problem or "uncertain_site"
            if unknown:
                self.alignment.unknown(row, "relations", unknown)
            if not row["changes"]:
                row["changes"].append("resolution_only" if observations else "unchanged")

    def impact(self, starts, depth):
        alignment = self.alignment
        nodes = {}
        edges = {}
        roots = set()
        for side, root in enumerate(starts):
            if root is None:
                continue
            distances, direct, traversed = self._walk(side, root, depth)
            side_key, site_key = ("new", "newSite") if side else ("old", "oldSite")
            node_ids = {}
            for ident, distance in distances.items():
                row = alignment.row(side, ident)
                node_id = row["lineageKey"] or row["changeId"]
                node_ids[ident] = node_id
                node = nodes.setdefault(node_id, {"id": node_id, "old": None, "new": None,
                                                  "depth": distance, "isDirectCaller": False, "changes": row["changes"]})
                node[side_key] = row[side_key]
                node["depth"] = min(node["depth"], distance)
                node["isDirectCaller"] |= ident in direct
            roots.add(node_ids[root])
            for site in traversed:
                summary = self.by_site[side][site.id]
                ident = summary["id"]
                edge = edges.setdefault(ident, {
                    "id": ident, "source": node_ids[site.source], "target": node_ids[site.target],
                    "siteStatus": summary["siteStatus"], "oldSite": None, "newSite": None,
                })
                edge[site_key] = site.ref

        reasons = []
        ordered_nodes = sorted(nodes.values(), key=lambda node: (node["depth"], node["id"]))
        if len(ordered_nodes) > MAX_NODES:
            reasons.append("node_limit")
        ordered_nodes = ordered_nodes[:MAX_NODES]
        kept = {node["id"] for node in ordered_nodes}
        ordered_edges = sorted((e for e in edges.values() if e["source"] in kept and e["target"] in kept),
                               key=lambda e: (nodes[e["target"]]["depth"], nodes[e["source"]]["depth"], e["id"]))
        if len(ordered_edges) > MAX_EDGES:
            reasons.append("edge_limit")
        ordered_edges = ordered_edges[:MAX_EDGES]
        for row in ordered_nodes:
            row["side"] = _side(row["old"], row["new"])
        for row in ordered_edges:
            row["side"] = _side(row["oldSite"], row["newSite"])
        return {"roots": sorted(roots), "nodes": ordered_nodes, "edges": ordered_edges, "depth": depth,
                "truncated": bool(reasons), "truncationReasons": reasons}

    def _walk(self, side, root, depth):
        distances, direct, traversed = {root: 0}, set(), []
        pending = deque([root])
        while pending:
            target = pending.popleft()
            distance = distances[target]
            if distance == depth:
                continue
            for site in self.incoming[side].get(target, []):
                traversed.append(site)
                if target == root:
                    direct.add(site.source)
                if site.source not in distances:
                    distances[site.source] = distance + 1
                    pending.append(site.source)
        return distances, direct, traversed


def _side(old, new):
    return "both" if old and new else "old" if old else "new"
