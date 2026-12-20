import * as brand from '../../shared/brand.ts';
import { fileURLToPath } from 'node:url';

// esbuild cannot tree-shake properties of the shared BRAND object. Project it
// once at the module boundary so imports through shared utilities use the same
// constants as desktop/src. Keep derived exports separate for tree shaking.
export const mainBrand = {
  name: 'main-brand',
  setup(builder) {
    const source = fileURLToPath(new URL('../../shared/brand.ts', import.meta.url));
    builder.onLoad({ filter: /[\\/]brand\.ts$/ }, ({ path }) => {
      if (path !== source) return;
      const { displayName, artifactPrefix, internal, legacy } = brand.BRAND;
      const { macBundleBaseName, macExecutableName, winExecutableName, linuxExecutableName, sentryReleasePrefix, profileName, candidateProfileName } = internal;
      const { displayNames, macBundleNames } = legacy;
      const constants = {
        ...brand,
        BRAND: {
          displayName, artifactPrefix, slug: brand.BRAND.slug,
          internal: {
            macBundleBaseName, macExecutableName, winExecutableName, linuxExecutableName, sentryReleasePrefix,
            profileName, candidateProfileName, appId: internal.appId, candidateAppId: internal.candidateAppId,
            homeDirName: internal.homeDirName, defaultProjectsDirName: internal.defaultProjectsDirName,
            deepLinkSchemes: internal.deepLinkSchemes, candidateDeepLinkSchemes: internal.candidateDeepLinkSchemes,
            primaryArchiveExt: internal.primaryArchiveExt, updateProtocol: internal.updateProtocol,
            candidateUpdateProtocol: internal.candidateUpdateProtocol, updateFeedOrigin: internal.updateFeedOrigin,
            updateFeedPrefix: internal.updateFeedPrefix, mcpServerName: internal.mcpServerName,
          },
          legacy: { displayNames, macBundleNames, archiveExtensions: legacy.archiveExtensions },
        },
      };
      return {
        contents: Object.entries(constants)
          .filter(([, value]) => typeof value !== 'function')
          .map(([name, value]) => `export const ${name} = ${JSON.stringify(value)};`)
          .join('\n'),
        loader: 'js',
      };
    });
  },
};
