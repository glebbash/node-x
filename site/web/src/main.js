import { create, commands, URI } from '/web/vscode/out/vs/workbench/workbench.web.main.internal.js';

const cfg = await (await fetch('/web/web-config.json', { cache: 'no-cache' })).json();
// The starting point of a new visitor: settings and UI state, exported from VS Code (see the site README).
const profileText = await (await fetch('/web/web.code-profile', { cache: 'no-cache' })).text();
const origin = { scheme: location.protocol.slice(0, -1), authority: location.host };

if (!self.crossOriginIsolated) {
  console.warn('Page is not cross-origin isolated, the TypeScript server runs without project-wide IntelliSense. Check the COOP/COEP headers.');
}

create(document.body, {
  productConfiguration: {
    enableTelemetry: false,
    nameShort: 'node-x web',
    nameLong: 'node-x web',
    // No extension gallery: Microsoft's Marketplace is only for Microsoft's products.
    extensionsGallery: undefined,
    extensionEnabledApiProposals: {
      'node-x-web.node-x': ['fileSearchProvider', 'textSearchProvider'],
    },
  },
  additionalBuiltinExtensions: cfg.extensions.map((e) => ({ ...origin, path: `/web/extensions/${e}` })),
  configurationDefaults: {
    'workbench.colorTheme': cfg.defaultTheme,
    'workbench.startupEditor': 'none',
    'window.title': '${dirty}${activeEditorShort}${separator}${appName}',
    'workbench.colorCustomizations': {
      'statusBarItem.remoteBackground': '#0f7b48',
      'statusBarItem.remoteForeground': '#ffffff',
      'statusBarItem.remoteHoverBackground': '#138a52',
    },
    'files.exclude': { '**/.node-x': true, '**/.git': true },
    'search.exclude': { '**/.node-x': true, '**/.git': true },
    'files.watcherExclude': { '**/.node-x/**': true },
    'editor.minimap.enabled': false,
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'extensions.autoCheckUpdates': false,
    'git.enabled': false,
    'github.gitAuthentication': false,
    // Scripts only get the types node-x gives them, not whatever the web TS server would fetch.
    'js/ts.tsserver.web.typeAcquisition.enabled': false,
    'typescript.tsserver.web.typeAcquisition.enabled': false,
    'chat.disableAIFeatures': true,
    'chat.agent.enabled': false,
    'chat.commandCenter.enabled': false,
    'chat.unifiedAgentsBar.enabled': false,
    'chat.viewSessions.enabled': false,
    'chat.restoreLastPanelSession': false,
    'window.commandCenter': false,
    'workbench.layoutControl.enabled': false,
    'terminal.integrated.initialHint': false,
    'workbench.tips.enabled': false,
  },
  profile: { name: 'node-x web', contents: profileText },
  windowIndicator: { label: 'node-x web', tooltip: 'About node-x web', command: 'node-x.about' },
  commands: [
    {
      // Replaces the terminal profile picker with the only profile there is.
      id: 'workbench.action.terminal.new',
      handler: () => commands.executeCommand('node-x.newShell'),
    },
    {
      // Called by extensions, a web worker can't start a download or open a tab.
      id: 'node-x-web.download',
      handler: (name, mime, base64) => {
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
        const a = Object.assign(document.createElement('a'), {
          href: URL.createObjectURL(new Blob([bytes], { type: mime })),
          download: name,
        });
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      },
    },
  ],
  webviewEndpoint: `${location.origin}/web/vscode/out/vs/workbench/contrib/webview/browser/pre`,
  workspaceProvider: {
    // The last path segment is the Explorer's title.
    workspace: { folderUri: URI.parse('scratch:/node-x-web') },
    trusted: true,
    async open() {
      return false;
    },
  },
});

// A browser reload doesn't wait for VS Code to save which files are open, so the reload keys go through its own
// reload, which saves first.
addEventListener(
  'keydown',
  (e) => {
    const reload = e.key === 'F5' || ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'r');
    if (!reload) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    commands.executeCommand('workbench.action.reloadWindow');
  },
  true,
);

// A terminal panel restored as open from the saved UI state is empty, so start a shell in it.
(async () => {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const view = document.querySelector('.integrated-terminal');
    if (view && view.offsetParent !== null && view.clientHeight > 0) {
      try {
        await commands.executeCommand('node-x.ensureShell');
        return;
      } catch {
        // the extension host isn't ready yet
      }
    }
  }
})();
