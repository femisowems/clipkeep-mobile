// CSS imports are handled by Metro / the web bundler at build time.
// These ambient declarations give TypeScript the module shapes it needs
// for `*.css` side-effect imports and `*.module.css` class maps.
declare module '*.module.css' {
  const classes: { readonly [key: string]: string };
  export default classes;
}

declare module '*.css';
