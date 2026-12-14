import { create, commands, URI } from '/play/vscode/out/vs/workbench/workbench.web.main.internal.js';

const cfg = await (await fetch('/play/playground-config.json', { cache: 'no-cache' })).json();
const origin = { scheme: location.protocol.slice(0, -1), authority: location.host };

if (!self.crossOriginIsolated) {
  console.warn('Page is not cross-origin isolated, the TypeScript server runs without project-wide IntelliSense. Check the COOP/COEP headers.');
}

create(document.body, {
  productConfiguration: {
    enableTelemetry: false,
    nameShort: 'node-x playground',
    nameLong: 'node-x playground',
    // No extension gallery: Microsoft's Marketplace is only for Microsoft's products.
    extensionsGallery: undefined,
    extensionEnabledApiProposals: {
      'node-x-playground.node-x': ['fileSearchProvider', 'textSearchProvider'],
    },
  },
  additionalBuiltinExtensions: cfg.extensions.map((e) => ({ ...origin, path: `/play/extensions/${e}` })),
  configurationDefaults: {
    'workbench.colorTheme': cfg.defaultTheme,
    'workbench.startupEditor': 'none',
    'window.title': '${dirty}${activeEditorShort}${separator}${appName}',
    'workbench.colorCustomizations': {
      'statusBarItem.remoteBackground': '#0f7b48',
      'statusBarItem.remoteForeground': '#ffffff',
      'statusBarItem.remoteHoverBackground': '#138a52',
    },
    'files.exclude': { '**/.node-x': true },
    'search.exclude': { '**/.node-x': true },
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
  windowIndicator: { label: 'node-x playground', tooltip: 'About the node-x playground', command: 'node-x.about' },
  commands: [
    {
      // Replaces the terminal profile picker with the only profile there is.
      id: 'workbench.action.terminal.new',
      handler: () => commands.executeCommand('node-x.newShell'),
    },
    {
      // Called by extensions, a web worker can't start a download or open a tab.
      id: 'playground.download',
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
  webviewEndpoint: `${location.origin}/play/vscode/out/vs/workbench/contrib/webview/browser/pre`,
  workspaceProvider: {
    // The last path segment is the Explorer's title.
    workspace: { folderUri: URI.parse('scratch:/playground') },
    trusted: true,
    async open() {
      return false;
    },
  },
});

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
