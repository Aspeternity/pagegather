// The first choice in each field is the default for a new export.
const bookFields = [
  { name:'indent', label:'首行缩进', choices:[['2em','缩进 2 字'], ['0','顶格'], ['auto','跟随阅读器']] },
  { name:'heading', label:'章标题对齐', choices:[['center','居中'], ['left','左对齐'], ['auto','跟随阅读器']] },
  { name:'gap', label:'段后间距', choices:[['auto','跟随阅读器'], ['0','无额外间距'], ['0.5em','半个字高'], ['1em','一个字高']] },
];
const textFields = [
  { name:'paragraphs', label:'段落之间', choices:[['single','只换行'], ['blank','空一行']] },
];

export const exportFields = (format) => format === 'txt' ? textFields : bookFields;

export function exportLayout(format, options = {}) {
  const layout = {};
  for (const {name, choices} of exportFields(format)) {
    const value = Object.hasOwn(options, name) ? options[name] : choices[0][0];
    if (!choices.some(([key]) => key === value)) throw new RangeError('导出排版选项无效。');
    layout[name] = value;
  }
  return layout;
}
