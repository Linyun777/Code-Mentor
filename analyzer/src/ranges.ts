import type { Range } from "./protocol.js";

export class TextRanges {
  private readonly starts = [0];

  constructor(text: string) {
    for (const match of text.matchAll(/\r\n|\r|\n/gu)) {
      this.starts.push(match.index + match[0].length);
    }
  }

  private position(offset: number): [number, number] {
    let low = 0;
    let high = this.starts.length;
    while (low + 1 < high) {
      const middle = (low + high) >>> 1;
      if (this.starts[middle] <= offset) low = middle;
      else high = middle;
    }
    return [low + 1, offset - this.starts[low] + 1];
  }

  range(startOffset: number, endOffset: number): Range {
    const [startLineNumber, startColumn] = this.position(startOffset);
    const [endLineNumber, endColumn] = this.position(endOffset);
    return { startOffset, endOffset, startLineNumber, startColumn, endLineNumber, endColumn };
  }
}
