// A-21: Tailwind 3.4.17 + DaisyUI 4.12.23 build for the Magpie quota panel.
// ESM because package.json has "type": "module". The panel is plain HTML + one
// ES-module renderer, so the content globs point straight at the markup and the
// strings that emit class names. No framework, no runtime, no CDN.
import daisyui from 'daisyui';

export default {
  content: ['./page/**/*.html', './page/ui.js', './src/render.js'],
  theme: { extend: {} },
  // Every conditional class in render.js is a complete literal (badge-success /
  // badge-warning / badge-ghost ...). Nothing is assembled as `foo-${bar}`, so
  // the JIT scanner sees all of them: no safelist is needed. Kept explicit and
  // empty so a future "just concat it" change has an obvious home — and fails
  // the class-interpolation self-check in the delivery gate.
  safelist: [],
  plugins: [daisyui],
  daisyui: {
    themes: ['light'],
    logs: false,
    // .loading embeds an inline SVG mask with an `http://www.w3.org` xmlns;
    // the panel never uses a spinner and app.css must be literally free of
    // any http:// token (magpie reverse proxy: connect-src 'none').
    // Reliability comes from an explicit exclude, not from relying on JIT.
    exclude: { components: ['loading'] },
  },
};
