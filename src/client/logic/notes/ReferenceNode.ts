// oxlint-disable no-underscore-dangle
import type { TextMatchTransformer } from "@lexical/markdown";
import {
  $applyNodeReplacement,
  TextNode,
  type EditorConfig,
  type NodeKey,
  type SerializedTextNode,
} from "lexical";
import { REFERENCE_IMPORT, REFERENCE_TYPING } from "../../../shared/references.ts";

type SerializedReferenceNode = SerializedTextNode & { seq: number };

export class ReferenceNode extends TextNode {
  __seq: number;

  static getType(): string {
    return "reference";
  }

  static clone(node: ReferenceNode): ReferenceNode {
    return new ReferenceNode(node.__seq, node.__key);
  }

  constructor(seq: number, key?: NodeKey) {
    super(String(seq), key);
    this.__seq = seq;
  }

  getSeq(): number {
    return this.getLatest().__seq;
  }

  createDOM(config: EditorConfig): HTMLElement {
    const dom = super.createDOM(config);
    dom.classList.add("note-ref");
    return dom;
  }

  static importJSON(serialized: SerializedReferenceNode): ReferenceNode {
    return $createReferenceNode(serialized.seq);
  }

  exportJSON(): SerializedReferenceNode {
    return { ...super.exportJSON(), seq: this.__seq, type: "reference", version: 1 };
  }
}

function $createReferenceNode(seq: number): ReferenceNode {
  const node = new ReferenceNode(seq);
  node.setMode("token");
  return $applyNodeReplacement(node);
}

export const referenceTransformer = (validSeqs: ReadonlySet<number>): TextMatchTransformer => ({
  dependencies: [ReferenceNode],
  export: (node) => (node instanceof ReferenceNode ? `[[${node.getSeq()}]]` : null),
  importRegExp: REFERENCE_IMPORT,
  regExp: REFERENCE_TYPING,
  replace: (textNode, match) => {
    const seq = Number(match[1]);
    if (validSeqs.has(seq)) textNode.replace($createReferenceNode(seq));
  },
  trigger: "]",
  type: "text-match",
});
