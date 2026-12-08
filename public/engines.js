import { api, escape, sourceNames } from './ui.js';

const engineLabels = { native: '内置 fetch', flare: 'FlareSolverr', cdp: 'CloakBrowser（CDP）' };

export async function showEngines({ main, current }) {
  const saved = await api('/engines');
  if (!current()) return;
  const activeFallbacks = saved.runtime?.activeFallbacks ?? {};
  const address = (name, label, placeholder) => `<label>${label}<input name="${name}" type="url" placeholder="${placeholder}" value="${escape(saved[name])}"></label>`;
  const numeric = (name, label, min, max) => `<label>${label}<input name="${name}" type="number" min="${min}" max="${max}" required value="${saved[name]}"></label>`;
  const test = (name) => `<div class="engine-test"><button type="button" data-test="${name}">测试连接</button><output data-status="${name}" aria-live="polite"></output></div>`;
  const sourceRow = ([id, name]) => {
    const primary = saved.sources?.[id] ?? 'native';
    const fallback = saved.fallbacks?.[id] ?? 'none';
    const active = activeFallbacks[id];
    const badge = active ? `<span class="engine-badge">当前已自动回退至 ${escape(engineLabels[active.engine] ?? active.engine)}</span>` : '';
    return `<div class="engine-source" data-source-row="${escape(id)}">
      <div class="engine-source-head"><strong>${escape(name)}</strong>${badge}</div>
      <div class="engine-fields">
        <label>主引擎<select data-source="${escape(id)}">
          <option value="native"${primary === 'native' ? ' selected' : ''}>内置 fetch</option>
          <option value="flare"${primary === 'flare' ? ' selected' : ''}>FlareSolverr</option>
          <option value="cdp"${primary === 'cdp' ? ' selected' : ''}>CloakBrowser（CDP）</option>
        </select></label>
        <label>自动回退（遇拦截或异常切换）<select data-fallback="${escape(id)}">
          <option value="none"${fallback === 'none' ? ' selected' : ''}>不回退</option>
          <option value="flare"${fallback === 'flare' ? ' selected' : ''}>FlareSolverr</option>
          <option value="cdp"${fallback === 'cdp' ? ' selected' : ''}>CloakBrowser（CDP）</option>
        </select></label>
      </div>
    </div>`;
  };

  main.innerHTML = `<header class="page-head"><h1>采集引擎</h1></header>
    <form class="engine-form">
      <section class="panel engine-panel"><h2>书源设置</h2>
        <p class="muted">为每个书源选择主引擎，并可配置遇拦截或访问异常时的自动回退引擎。</p>
        <div class="engine-sources">${[...sourceNames].map(sourceRow).join('')}</div>
      </section>
      <section class="panel engine-panel"><h2>FlareSolverr</h2>
        <p class="muted">通过外置 FlareSolverr 的 /v1 接口采集网页，图片与同源接口请求自动复用会话 Cookie。</p>
        ${address('flare', '服务地址', 'http://flaresolverr:8191')}
        <div class="engine-toggles">
          <label class="engine-toggle"><input name="flareSession" type="checkbox" ${saved.flareSession ? 'checked' : ''}>复用持久会话</label>
          <label class="engine-toggle"><input name="flareReuseCookies" type="checkbox" ${saved.flareReuseCookies ? 'checked' : ''}>复用 Cookie 加速后续页面请求</label>
        </div>
        <div class="engine-fields">
          ${numeric('flareTimeoutSeconds', '单次请求超时（15–180 秒）', 15, 180)}
          ${numeric('flareConcurrency', '最大并发（1–5）', 1, 5)}
          ${numeric('flareSessionTtlMinutes', '会话时长（5–120 分钟）', 5, 120)}
        </div>
        ${test('flare')}
      </section>
      <section class="panel engine-panel"><h2>CloakBrowser（CDP）</h2>
        <p class="muted">通过外置 CloakBrowser 的 CDP 接口连接浏览器采集，并在会话内复用 Cookie。</p>
        ${address('cdp', 'CDP 服务地址', 'http://cloakbrowser:9222')}
        <label class="engine-toggle"><input name="geoip" type="checkbox" ${saved.geoip ? 'checked' : ''}>随连接请求 GeoIP 地区配置</label>
        <div class="engine-fields">
          ${numeric('connectSeconds', '连接超时（3–30 秒）', 3, 30)}
          ${numeric('totalSeconds', '请求总超时（10–120 秒）', 10, 120)}
          ${numeric('concurrency', '最大并发（1–10）', 1, 10)}
        </div>
        ${test('cdp')}
      </section>
      <div class="engine-test"><button class="primary" type="submit">保存设置</button><output data-status="save" aria-live="polite"></output></div>
    </form>`;

  const form = main.querySelector('form');
  const controls = form.elements;
  const status = name => form.querySelector(`[data-status="${name}"]`);
  let revision = 0;

  function syncControls() {
    for (const row of form.querySelectorAll('[data-source-row]')) {
      const primary = row.querySelector('[data-source]');
      const fallback = row.querySelector('[data-fallback]');
      for (const option of fallback.options) {
        option.disabled = option.value !== 'none' && option.value === primary.value;
      }
      if (fallback.value === primary.value) fallback.value = 'none';
    }
    controls.flareSessionTtlMinutes.disabled = !controls.flareSession.checked;
  }

  function setStatus(name, text, isError = false) {
    const out = status(name);
    out.textContent = text;
    out.classList.toggle('warning-text', isError);
  }

  function read() {
    const sources = Object.fromEntries([...form.querySelectorAll('[data-source]')].map(el => [el.dataset.source, el.value]));
    const fallbacks = {};
    for (const el of form.querySelectorAll('[data-fallback]')) {
      if (el.value !== 'none') fallbacks[el.dataset.fallback] = el.value;
    }
    return {
      cdp: controls.cdp.value.trim(),
      flare: controls.flare.value.trim(),
      geoip: controls.geoip.checked,
      connectSeconds: controls.connectSeconds.valueAsNumber,
      totalSeconds: controls.totalSeconds.valueAsNumber,
      concurrency: controls.concurrency.valueAsNumber,
      flareTimeoutSeconds: controls.flareTimeoutSeconds.valueAsNumber,
      flareConcurrency: controls.flareConcurrency.valueAsNumber,
      flareSession: controls.flareSession.checked,
      flareSessionTtlMinutes: controls.flareSessionTtlMinutes.valueAsNumber,
      flareReuseCookies: controls.flareReuseCookies.checked,
      sources,
      fallbacks,
    };
  }

  syncControls();

  const onDirty = () => {
    syncControls();
    revision++;
    form.querySelectorAll('output').forEach(el => {
      el.textContent = '';
      el.classList.remove('warning-text');
    });
    setStatus('save', '有未保存的修改');
  };
  form.oninput = onDirty;
  form.onchange = onDirty;

  for (const button of form.querySelectorAll('[data-test]')) {
    button.onclick = async () => {
      const engine = button.dataset.test;
      const field = controls[engine];
      if (!field.value.trim() || !field.reportValidity()) {
        field.focus();
        setStatus(engine, '请填写有效的服务地址。', true);
        return;
      }
      const start = revision;
      button.disabled = true;
      setStatus(engine, '正在测试…');
      const config = read();
      const payload = engine === 'flare'
        ? { flare: config.flare, connectSeconds: config.connectSeconds, totalSeconds: config.totalSeconds, flareTimeoutSeconds: config.flareTimeoutSeconds, flareConcurrency: config.flareConcurrency, flareSession: config.flareSession, flareSessionTtlMinutes: config.flareSessionTtlMinutes, flareReuseCookies: config.flareReuseCookies }
        : { ...config, flare: '' };
      try {
        const result = await api(`/engines/${engine}/test`, 'POST', payload);
        if (start === revision) {
          const summary = engine === 'flare'
            ? [
                '连接正常',
                `FlareSolverr ${result.version}`,
                Number.isInteger(result.sessions) ? `${result.sessions} 个活跃会话` : '',
                `${(result.elapsedMs / 1000).toFixed(2)} 秒`,
              ]
            : [
                '连接正常',
                `Chromium ${result.version}`,
                result.timezone,
                result.locale,
                `${(result.elapsedMs / 1000).toFixed(2)} 秒`,
              ];
          setStatus(engine, summary.filter(Boolean).join(' · '));
        }
      } catch (error) {
        if (start === revision) setStatus(engine, error.message, true);
      } finally {
        button.disabled = false;
      }
    };
  }

  form.onsubmit = async event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const button = form.querySelector('[type=submit]');
    const start = revision;
    button.disabled = true;
    try {
      await api('/engines', 'PUT', read());
      if (start === revision) {
        form.querySelectorAll('.engine-badge').forEach(el => el.remove());
        setStatus('save', '已保存，从下一次书源请求起生效。');
      }
    } catch (error) {
      if (start === revision) setStatus('save', error.message, true);
    } finally {
      button.disabled = false;
    }
  };
}
