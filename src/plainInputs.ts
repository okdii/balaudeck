// macOS, iOS and Android capitalise the first letter and autocorrect words in
// every text field unless the field opts out. Nearly all of ours hold names,
// hosts, paths, keys or queries, where that silently changes what was typed
// ("root" → "Root"), so off is the default for each field as it is created.
// Notes and chat set spellCheck themselves to keep the red underline: React
// sets its props after creating the element, so they win.
const create = document.createElement;
document.createElement = function (this: Document, tag: string, options?: ElementCreationOptions) {
  const el = create.call(this, tag, options);
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    el.setAttribute("autocapitalize", "off");
    el.setAttribute("autocorrect", "off");
    // macOS delivers its corrections, capitals included, through spell checking.
    el.setAttribute("spellcheck", "false");
  }
  return el;
} as typeof document.createElement;
