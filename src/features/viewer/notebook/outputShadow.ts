/**
 * Stylesheet for the shadow root of a notebook `text/html` output.
 *
 * Document styles do not reach into a shadow tree, so this repeats the base
 * element rules of src/styles/base.css and the output table rules that used to
 * live in notebook.css. Inherited text styles and the theme's custom properties
 * still cross the boundary. Selectors keep their old specificity (":host table"
 * for ".nb-out__html table"), so an output's own <style> wins and loses
 * exactly as before.
 */
export const OUTPUT_SHADOW_CSS = `
:host { display: block; }
*, *::before, *::after { box-sizing: border-box; }
.nb-out__root > :first-child { margin-top: 0; }
.nb-out__root > :last-child { margin-bottom: 0; }
button, input, textarea, select { font: inherit; color: inherit; }
button {
  background: none;
  border: 0;
  padding: 0;
  margin: 0;
  cursor: pointer;
  -webkit-user-select: none;
  user-select: none;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; text-underline-offset: 2px; }
h1, h2, h3, h4, h5, h6, p { margin: 0; }
code, kbd, pre { font-family: var(--font-mono); }
kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 19px;
  padding: 0 5px;
  border: 1px solid var(--border-strong);
  border-bottom-width: 2px;
  border-radius: var(--radius-xs);
  background: var(--surface-2);
  color: var(--text-2);
  font-size: 10.5px;
  line-height: 1;
  font-weight: 500;
  white-space: nowrap;
}
::selection { background: var(--selection); color: var(--text); }
:focus { outline: none; }
:focus-visible {
  outline: 3px solid rgb(var(--accent-rgb) / 0.32);
  outline-offset: 2px;
  border-radius: 6px;
}
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb {
  background: var(--scrollbar);
  border: 2px solid transparent;
  background-clip: padding-box;
  border-radius: 999px;
}
::-webkit-scrollbar-thumb:hover {
  background: var(--scrollbar-hover);
  border: 2px solid transparent;
  background-clip: padding-box;
}
::-webkit-scrollbar-corner { background: transparent; }
:host table { border-collapse: collapse; font-size: 0.92em; }
:host th,
:host td {
  padding: 4px 10px;
  border: 1px solid var(--border);
  text-align: left;
}
:host th {
  background: var(--surface-2);
  color: var(--text-2);
  font-weight: 600;
}
/* The in-app setting arrives as an attribute on the host, because the
   :root[data-reduce-motion] rule cannot match inside the shadow tree. */
:host([data-reduce-motion="true"]) *,
:host([data-reduce-motion="true"]) *::before,
:host([data-reduce-motion="true"]) *::after {
  animation-duration: 0.01ms !important;
  animation-delay: 0ms !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0.01ms !important;
  transition-delay: 0ms !important;
  scroll-behavior: auto !important;
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-delay: 0ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    transition-delay: 0ms !important;
    scroll-behavior: auto !important;
  }
}
`;
