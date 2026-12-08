const choices = {
  mode:[['manual','手动切章'],['continuous','连续阅读']],
  theme:[['paper','纸色'],['light','浅色'],['dark','深色'],['system','跟随系统']],
  font:[['serif','宋体'],['sans','黑体']],
  lines:[['1.5','紧凑'],['1.7','标准'],['1.9','宽松']],
  gap:[['0.35','紧凑'],['0.65','标准'],['1','宽松']],
  width:[['36','窄'],['46','标准'],['58','宽']],
};
const labels = {mode:'阅读方式',theme:'外观', font:'正文字体', lines:'行距', gap:'段距', width:'正文宽度'};
const sizes = [16,18,20,22,24,26,28,32];
export function readerPreferences(book) {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('reading-preferences')) || {}; } catch {}
  const legacy = {small:16,regular:18,large:22}[localStorage.getItem('reader-font')];
  const defaults = {mode:'manual',theme:'paper',font:'serif',width:'46',lines:String(book.line_height),gap:String(book.paragraph_gap)};
  const prefs = {};
  for (const [key,list] of Object.entries(choices)) {
    prefs[key] = list.some(([v]) => v === saved[key]) ? saved[key] : defaults[key];
  }
  prefs.size = sizes.includes(saved.size) ? saved.size : legacy || 20;
  return prefs;
}
export function applyPreferences(main,book,prefs) {
  document.body.dataset.readerTheme = prefs.theme;
  main.style.setProperty('--reader-width',prefs.width + 'rem');
  const page = main.querySelector('.reading-page');
  page.style.setProperty('--reader-font',prefs.font === 'sans' ? 'var(--sans)' : 'var(--serif)');
  page.style.setProperty('--reader-size',prefs.size+'px');
  page.style.setProperty('--reader-lines',prefs.lines);
  page.style.setProperty('--gap',prefs.gap+'em');
  page.style.setProperty('--indent',book.indent+'em');
}
export function settingsPanel(container,prefs,onChange) {
  function draw() {
    const groups = Object.entries(choices).map(([key,list]) => `<fieldset><legend>${labels[key]}</legend><div class="reader-choices">${list.map(([value,label]) => `<button type="button" data-pref="${key}" data-value="${value}" aria-pressed="${prefs[key]===value}">${label}</button>`).join('')}</div></fieldset>`);
    groups.splice(3,0,`<fieldset><legend>字号</legend><div class="size-step"><button aria-label="减小字号" data-step="-1" ${prefs.size===sizes[0]?'disabled':''}>A−</button><output>${prefs.size} px</output><button aria-label="增大字号" data-step="1" ${prefs.size===sizes.at(-1)?'disabled':''}>A＋</button></div></fieldset>`);
    container.innerHTML = groups.join('');
  }
  draw();
  container.onclick = (event) => {
    const control = event.target.closest('button');
    if (!control) return;
    const {pref,value,step} = control.dataset;
    if (step) prefs.size = sizes[sizes.indexOf(prefs.size)+Number(step)];
    else prefs[pref] = value;
    try {localStorage.setItem('reading-preferences',JSON.stringify(prefs));} catch {}
    onChange();
    draw();
    const selector = step ? `[data-step="${step}"]:enabled` : `[data-pref="${pref}"][data-value="${value}"]`;
    (container.querySelector(selector) || container.querySelector('[data-step]:enabled')).focus({preventScroll:true});
  };
}
