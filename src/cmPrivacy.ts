// CodeMirror extension: with privacy mode on, blur detected secrets (and the
// user's privacy patterns) inside an editor — hover a token to reveal it.

import { Decoration, MatchDecorator, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { secretRegex } from "./privacy";

const mark = Decoration.mark({ class: "pv-pattern" });

/** The extension for the current settings (empty when privacy is off).
 *  Rebuild it when settings change. */
export function privacyExtension(): Extension {
  const re = secretRegex();
  if (!re) return [];
  const decorator = new MatchDecorator({
    regexp: new RegExp(re.source, "gi"),
    decoration: () => mark,
    maxLength: 4000,
  });
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = decorator.createDeco(view);
      }
      update(u: ViewUpdate) {
        this.decorations = decorator.updateDeco(u, this.decorations);
      }
    },
    { decorations: (v) => v.decorations },
  );
}
