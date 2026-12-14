// The fork demo on the front page: one script, written twice.
// Plain DOM, no dependencies. Without JS the page shows the end state from index.html.
'use strict';

(() => {
  const lanesEl = document.getElementById('lanes');
  const captionEl = document.getElementById('caption');
  const tabs = [...document.querySelectorAll('.steps button')];
  const replay = document.getElementById('replay');
  if (!lanesEl || !captionEl) return;

  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const TYPE_MS = 42;

  const PLAIN = [
    '#!/usr/bin/env node',
    "const name = process.argv[2] ?? 'world'",
    'console.log(`Hello, ${name}!`)',
  ];
  const WITH_X = [
    '#!/usr/bin/env node-x',
    "import chalk from 'npm:chalk@6.0.1'",
    '',
    "const name = process.argv[2] ?? 'world'",
    'console.log(`Hello, ${chalk.green(name)}!`)',
  ];
  const USUAL = [
    '#!/usr/bin/env node',
    "import chalk from 'chalk'",
    '',
    "const name = process.argv[2] ?? 'world'",
    'console.log(`Hello, ${chalk.green(name)}!`)',
  ];
  const TSCONFIG = [
    '{',
    '  "compilerOptions": {',
    '    "module": "nodenext",',
    '    "types": ["node"],',
    '    "noEmit": true,',
    '    "allowImportingTsExtensions": true,',
    '    "erasableSyntaxOnly": true',
    '  }',
    '}',
  ];
  const HELLO = 'Hello, world!';
  const HELLO_GREEN = 'Hello, <span class="g">world</span>!';

  const STEPS = [
    {
      caption: 'Start with a plain Node script. One file, runs anywhere Node does.',
      lanes: [
        {
          title: 'your script',
          start: { tab: 'hello.js', code: PLAIN, folder: ['hello.js'] },
          actions: [
            ['wait', 500],
            ['type', 'chmod +x hello.js'],
            ['type', './hello.js'],
            ['out', HELLO],
          ],
        },
      ],
    },
    {
      caption: 'Now it needs a package. Say, chalk for some color.',
      lanes: [
        {
          title: 'with node-x',
          start: { tab: 'hello.js', code: PLAIN, folder: ['hello.js'] },
          actions: [
            ['wait', 400],
            ['insert', 0, 19, '-x'],
            ['wait', 300],
            ['insertLine', 1, "import chalk from 'npm:chalk@6.0.1'"],
            ['insertLine', 2, ''],
            ['setLine', 4, 'console.log(`Hello, ${chalk.green(name)}!`)', [20, 40]],
            ['wait', 300],
            ['type', './hello.js'],
            ['out', HELLO_GREEN],
            ['score', 'Two characters and an import.'],
          ],
        },
        {
          title: 'the usual way',
          start: { tab: 'hello.js', code: PLAIN, folder: ['hello.js'] },
          actions: [
            ['wait', 400],
            ['type', 'npm init -y'],
            ['out', '<span class="c">Wrote to package.json</span>'],
            ['folder', 'package.json'],
            ['type', 'npm i chalk'],
            ['out', '<span class="c">added 1 package in 1s</span>'],
            ['folder', 'package-lock.json'],
            ['folder', 'node_modules/'],
            ['code', USUAL, [[1, 0, 25], [4, 20, 40]]],
            ['type', './hello.js'],
            ['out', '<span class="w">Warning: Module type of hello.js is not specified.</span>'],
            ['out', '<span class="w">To eliminate this warning, add "type": "module" to package.json.</span>'],
            ['out', HELLO_GREEN],
            ['type', 'npm pkg set type=module'],
            ['type', './hello.js'],
            ['out', HELLO_GREEN],
            ['score', 'Three commands and three new things in the folder.'],
          ],
        },
      ],
    },
    {
      caption: 'Then you want types in your editor.',
      lanes: [
        {
          title: 'with node-x',
          start: { tab: 'hello.js', code: WITH_X, folder: ['hello.js'] },
          actions: [
            ['wait', 400],
            ['type', 'mv hello.js hello.ts'],
            ['tab', 'hello.ts'],
            ['folderSet', ['hello.ts']],
            ['insert', 3, 10, ': string'],
            ['wait', 300],
            ['hover', 4, '(property) green: ChalkInstance'],
            ['type', './hello.ts'],
            ['out', HELLO_GREEN],
            ['score', 'Rename it. Still one file.'],
          ],
        },
        {
          title: 'the usual way',
          start: { tab: 'hello.js', code: USUAL, folder: ['hello.js', 'package.json', 'package-lock.json', 'node_modules/'] },
          actions: [
            ['wait', 400],
            ['type', 'mv hello.js hello.ts'],
            ['tab', 'hello.ts'],
            ['folderSet', ['hello.ts', 'package.json', 'package-lock.json', 'node_modules/']],
            ['type', 'npm i -D typescript @types/node'],
            ['out', '<span class="c">added 3 packages in 2s</span>'],
            ['type', 'npx tsc --init'],
            ['out', '<span class="c">Created a new tsconfig.json</span>'],
            ['folder', 'tsconfig.json'],
            ['type', 'npx tsc --noEmit'],
            ['out', '<span class="e">hello.ts(4,14): error TS2591: Cannot find name \'process\'.</span>'],
            ['tab', 'tsconfig.json'],
            ['code', TSCONFIG, [[2, 0, 28], [3, 0, 22], [4, 0, 19], [5, 0, 38], [6, 0, 31]]],
            ['wait', 500],
            ['type', './hello.ts'],
            ['out', HELLO_GREEN],
            ['score', 'Two more installs, a config to tune, five things in the folder.'],
          ],
        },
      ],
    },
  ];

  // --- tiny highlighter: returns a class per character of one line ---
  const KEYWORDS = new Set(['import', 'from', 'const', 'let', 'await', 'async', 'function', 'return', 'if', 'else', 'new', 'export', 'true']);
  function classify(line) {
    const cls = new Array(line.length).fill('');
    if (line.startsWith('#!') || line.trimStart().startsWith('//')) return cls.fill('c');
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === "'" || ch === '"') {
        const end = line.indexOf(ch, i + 1);
        const stop = end < 0 ? line.length : end + 1;
        for (let j = i; j < stop; j++) cls[j] = 's';
        i = stop;
      } else if (ch === '`') {
        let j = i + 1;
        cls[i] = 's';
        while (j < line.length && line[j] !== '`') {
          if (line[j] === '$' && line[j + 1] === '{') {
            const close = line.indexOf('}', j);
            j = close < 0 ? line.length : close + 1;
          } else {
            cls[j++] = 's';
          }
        }
        if (j < line.length) cls[j++] = 's';
        i = j;
      } else if (/[A-Za-z_]/.test(ch)) {
        let j = i;
        while (j < line.length && /\w/.test(line[j])) j++;
        if (KEYWORDS.has(line.slice(i, j))) for (let k = i; k < j; k++) cls[k] = 'k';
        i = j;
      } else {
        i++;
      }
    }
    return cls;
  }

  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  function renderLine(line, marks) {
    const cls = classify(line);
    let html = '';
    let i = 0;
    while (i < line.length) {
      const marked = marks.some(([a, b]) => i >= a && i < b);
      let j = i + 1;
      while (j < line.length && cls[j] === cls[i] && marks.some(([a, b]) => j >= a && j < b) === marked) j++;
      let piece = esc(line.slice(i, j));
      if (cls[i]) piece = `<span class="${cls[i]}">${piece}</span>`;
      if (marked) piece = `<mark>${piece}</mark>`;
      html += piece;
      i = j;
    }
    return html;
  }

  // --- one lane on screen ---
  class Lane {
    constructor(spec, parent) {
      this.el = document.createElement('div');
      this.el.className = 'lane';
      this.el.innerHTML = `
        <div class="lane-title"></div>
        <div class="panel editor"><div class="tab"></div><pre></pre></div>
        <div class="panel term"><pre></pre></div>
        <div class="folder"></div>
        <div class="score"></div>`;
      this.el.querySelector('.lane-title').textContent = spec.title;
      this.tabEl = this.el.querySelector('.tab');
      this.codeEl = this.el.querySelector('.editor pre');
      this.termEl = this.el.querySelector('.term pre');
      this.folderEl = this.el.querySelector('.folder');
      this.scoreEl = this.el.querySelector('.score');
      parent.appendChild(this.el);

      this.tab = spec.start.tab;
      this.code = [...spec.start.code];
      this.marks = {}; // line -> [[from, to]]
      this.hoverAt = null;
      this.term = [];
      this.typing = null;
      this.folder = spec.start.folder.map((f) => ({ name: f, fresh: false }));
      this.render();
    }

    render() {
      this.tabEl.textContent = this.tab;
      this.codeEl.innerHTML = this.code
        .map((line, n) => {
          let html = renderLine(line, this.marks[n] || []);
          if (this.hoverAt && this.hoverAt.line === n) html += `<span class="hover-tip">${esc(this.hoverAt.text)}</span>`;
          return html;
        })
        .join('\n');
      const lines = [...this.term];
      if (this.typing !== null) lines.push(`<span class="p">$</span> ${esc(this.typing)}<span class="cursor"></span>`);
      this.termEl.innerHTML = lines.join('\n');
      this.termEl.scrollTop = this.termEl.scrollHeight;
      // render() runs on every typed character. Rebuilding the files list each
      // time would restart the new file's pop animation, so only touch it on a change.
      const folderHtml = this.folder
        .map((f) => `<span class="file${f.fresh ? ' new' : ''}">${esc(f.name)}</span>`)
        .join('');
      if (folderHtml !== this.folderHtml) {
        this.folderEl.innerHTML = folderHtml;
        this.folderHtml = folderHtml;
      }
    }

    async run(actions, sleep) {
      for (const [kind, ...args] of actions) {
        switch (kind) {
          case 'wait':
            await sleep(args[0]);
            break;
          case 'type': {
            const text = args[0];
            this.typing = '';
            this.render();
            for (const ch of text) {
              this.typing += ch;
              this.render();
              await sleep(TYPE_MS);
            }
            await sleep(250);
            this.term.push(`<span class="p">$</span> ${esc(text)}`);
            this.typing = null;
            this.render();
            await sleep(350);
            break;
          }
          case 'out':
            this.term.push(args[0]);
            this.render();
            await sleep(450);
            break;
          case 'insert': {
            const [line, col, text] = args;
            for (let k = 0; k < text.length; k++) {
              const cur = this.code[line];
              this.code[line] = cur.slice(0, col + k) + text[k] + cur.slice(col + k);
              this.marks[line] = [[col, col + k + 1]];
              this.render();
              await sleep(TYPE_MS * 2);
            }
            await sleep(200);
            break;
          }
          case 'insertLine': {
            const [at, text] = args;
            this.code.splice(at, 0, '');
            const shifted = {};
            for (const [n, m] of Object.entries(this.marks)) shifted[Number(n) >= at ? Number(n) + 1 : n] = m;
            this.marks = shifted;
            for (let k = 0; k < text.length; k++) {
              this.code[at] = text.slice(0, k + 1);
              this.marks[at] = [[0, k + 1]];
              this.render();
              await sleep(TYPE_MS);
            }
            this.render();
            await sleep(150);
            break;
          }
          case 'setLine': {
            const [line, text, mark] = args;
            this.code[line] = text;
            this.marks[line] = [mark];
            this.render();
            await sleep(500);
            break;
          }
          case 'code': {
            const [code, marks] = args;
            this.code = [...code];
            this.marks = {};
            for (const [line, a, b] of marks) (this.marks[line] ||= []).push([a, b]);
            this.hoverAt = null;
            this.render();
            await sleep(700);
            break;
          }
          case 'tab':
            this.tab = args[0];
            this.render();
            await sleep(300);
            break;
          case 'hover':
            this.hoverAt = { line: args[0], text: args[1] };
            this.render();
            await sleep(900);
            break;
          case 'folder':
            this.folder.forEach((f) => (f.fresh = false));
            this.folder.push({ name: args[0], fresh: true });
            this.render();
            await sleep(250);
            break;
          case 'folderSet':
            this.folder = args[0].map((name) => ({ name, fresh: false }));
            this.render();
            break;
          case 'score':
            this.scoreEl.textContent = args[0];
            break;
        }
      }
    }
  }

  let runId = 0;
  let current = -1;

  async function play(index, { auto }) {
    const id = ++runId;
    current = index;
    const step = STEPS[index];
    tabs.forEach((t, i) => t.setAttribute('aria-selected', String(i === index)));
    captionEl.textContent = step.caption;
    lanesEl.innerHTML = '';
    lanesEl.classList.toggle('single', step.lanes.length === 1);

    const cancelled = () => id !== runId;
    // With reduced motion every wait is skipped and the step lands on its end state.
    const sleep = (ms) =>
      new Promise((resolve, reject) => {
        if (cancelled()) return reject(new Error('cancelled'));
        if (reduced) return resolve();
        setTimeout(() => (cancelled() ? reject(new Error('cancelled')) : resolve()), ms);
      });

    const lanes = step.lanes.map((spec) => new Lane(spec, lanesEl));
    try {
      await Promise.all(lanes.map((lane, i) => lane.run(step.lanes[i].actions, sleep)));
      if (auto && !reduced && index + 1 < STEPS.length) {
        await sleep(2600);
        play(index + 1, { auto: true });
      }
    } catch {
      // a newer run took over
    }
  }

  tabs.forEach((t, i) => t.addEventListener('click', () => play(i, { auto: false })));
  replay?.addEventListener('click', () => play(0, { auto: true }));

  // Start when the demo scrolls into view, once.
  const demo = document.getElementById('demo');
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && current < 0) {
        io.disconnect();
        play(0, { auto: true });
      }
    }, { threshold: 0.35 });
    io.observe(demo);
  } else {
    play(0, { auto: true });
  }

  // Copy buttons.
  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const text = document.getElementById(btn.dataset.copy).textContent;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = 'Copied';
      } catch {
        const range = document.createRange();
        range.selectNodeContents(document.getElementById(btn.dataset.copy));
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        btn.textContent = 'Selected';
      }
      setTimeout(() => (btn.textContent = 'Copy'), 1600);
    });
  });
})();
