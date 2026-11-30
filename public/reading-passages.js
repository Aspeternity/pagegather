// Browser DOM and Cheerio expose the same nodeType / childNodes interface.
// Keep adjacent inline text together but never join text from separate blocks.
export const readingBlockSelector = 'p,div,li,pre,blockquote,h2,h3,h4,h5,h6';
const blockNames = new Set([...readingBlockSelector.split(','),'ul','ol','hr','br']);

export function readingPassages(root) {
  const passages = [];
  let text = '', nodes = [];
  function finish() {
    if (text.trim()) passages.push({text,nodes});
    text = '';
    nodes = [];
  }
  function visit(node) {
    if (node.nodeType === 3) {
      text += node.nodeValue;
      nodes.push(node);
      return;
    }
    const name = node.tagName?.toLowerCase();
    if (name === 'rt' || name === 'rp') return;
    const block = blockNames.has(name);
    if (block) finish();
    for (const child of node.childNodes || []) visit(child);
    if (block) finish();
  }
  visit(root);
  finish();
  return passages;
}
