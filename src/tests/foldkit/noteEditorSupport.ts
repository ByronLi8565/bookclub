// oxlint-disable no-underscore-dangle
import { $createParagraphNode, $createTextNode, $getRoot, type LexicalEditor } from "lexical";

export interface LexicalHost {
  __lexicalEditor?: LexicalEditor;
}

export const attachedEditor = (element: Element): LexicalEditor => {
  // SAFETY: Lexical stores the attached editor on its root element; absence is handled below.
  const editor = (element as LexicalHost).__lexicalEditor;
  if (!editor) throw new Error("no editor attached to the mounted element");
  return editor;
};

export const writeBody = (editor: LexicalEditor, text: string): void => {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      const paragraph = $createParagraphNode();
      paragraph.append($createTextNode(text));
      root.append(paragraph);
      paragraph.selectEnd();
    },
    { discrete: true },
  );
};
