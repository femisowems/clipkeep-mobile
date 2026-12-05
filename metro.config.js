// Metro configuration — the Expo defaults plus what expo-sqlite
// needs on web: .wasm as a resolvable asset, and the COOP/COEP
// headers that unlock SharedArrayBuffer for the SQLite worker
// (docs.expo.dev/versions/v58.0.0/sdk/sqlite — Web setup).
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

config.resolver.assetExts.push('wasm');

config.server.enhanceMiddleware = (middleware) => {
  return (req, res, next) => {
    res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    return middleware(req, res, next);
  };
};

module.exports = config;
