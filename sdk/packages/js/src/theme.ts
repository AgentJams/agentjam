// Invariant: these styles mirror the AgentJam web app's Tempo theme and its sign-in layout, light and dark.
export const pageStyles = `
:root {
  color-scheme: light dark;
  --background: #f7f7f8;
  --foreground: #131215;
  --muted-foreground: #5f5d66;
  --surface: #ffffff;
  --primary: #d03a0c;
  --primary-foreground: #ffffff;
  --shadow-color: #131215;
  --card: color-mix(in srgb, var(--surface) 82%, transparent);
  --accent: color-mix(in srgb, var(--foreground) 6%, transparent);
  --border: color-mix(in srgb, var(--foreground) 10%, transparent);
  --border-hover: color-mix(in srgb, var(--foreground) 15%, transparent);
  --elevation-lg: 0 4px 8px color-mix(in srgb, var(--shadow-color) 4%, transparent),
    0 32px 64px -28px color-mix(in srgb, var(--shadow-color) 32%, transparent);
  --primary-hover: color-mix(in srgb, var(--primary) 86%, var(--foreground));
  --radius-md: 6px;
  --radius-xl: 14px;
  --ease-out-quart: cubic-bezier(0.25, 1, 0.5, 1);
  --font-sans: "Suisse Intl", ui-sans-serif, system-ui, sans-serif;
}

@media (prefers-color-scheme: dark) {
  :root {
    --background: #0b0b0c;
    --foreground: #f6f5f4;
    --muted-foreground: #a19f9c;
    --surface: #161617;
    --primary: #ff7a36;
    --primary-foreground: #170a03;
    --shadow-color: #000000;
    --card: color-mix(in srgb, var(--surface) 72%, transparent);
    --accent: color-mix(in srgb, var(--foreground) 7%, transparent);
    --elevation-lg: inset 0 1px 0 hsl(0 0% 100% / 0.07),
      0 32px 64px -28px color-mix(in srgb, var(--shadow-color) 95%, transparent);
  }
}

@media (prefers-reduced-transparency: reduce) {
  :root { --card: var(--surface); }
}

*, ::before, ::after { box-sizing: border-box; }

html { height: 100%; text-rendering: optimizeLegibility; }

body {
  display: flex;
  flex-direction: column;
  min-height: 100dvh;
  margin: 0;
  background: var(--background);
  color: var(--foreground);
  font: 400 13px/20px var(--font-sans);
  -webkit-font-smoothing: antialiased;
}

::selection { background: color-mix(in srgb, var(--primary) 22%, transparent); }

h1, p, ul { margin: 0; }

header {
  display: flex;
  align-items: center;
  height: 56px;
  padding: 0 20px;
}

.wordmark {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 500;
  letter-spacing: -0.01em;
}

.wordmark svg { width: 16px; height: 16px; flex-shrink: 0; }

.logo-agent { fill: var(--foreground); }

.logo-jam, .wordmark .jam { fill: var(--primary); color: var(--primary); }

main {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 16px 16px 80px;
}

.card {
  width: 100%;
  max-width: 400px;
  padding: 8px;
}

.card > * + * { margin-top: 28px; }

h1 {
  font-size: 22px;
  font-weight: 500;
  line-height: 28px;
  letter-spacing: -0.015em;
  text-wrap: balance;
  overflow-wrap: anywhere;
}

.heading p {
  margin-top: 6px;
  color: var(--muted-foreground);
  text-wrap: pretty;
  overflow-wrap: anywhere;
}

.options {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 0;
  list-style: none;
}

.option, .button {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-height: 40px;
  padding: 10px 14px;
  border-radius: var(--radius-md);
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  text-decoration: none;
  cursor: pointer;
  user-select: none;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
  transition: color 200ms var(--ease-out-quart), background-color 200ms var(--ease-out-quart),
    border-color 200ms var(--ease-out-quart), transform 200ms var(--ease-out-quart);
}

.option:focus-visible, .button:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--background), 0 0 0 4px var(--primary);
}

.option:active, .button:active { transform: scale(0.98); }

.option {
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--foreground);
  text-align: left;
}

.option:hover { border-color: var(--border-hover); background: var(--accent); }

.icon { display: flex; flex-shrink: 0; width: 16px; height: 16px; }

.icon svg { width: 100%; height: 100%; }

.option-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.caption {
  color: var(--muted-foreground);
  font-size: 12px;
  font-weight: 400;
  line-height: 16px;
}

.button {
  justify-content: center;
  background: var(--primary);
  color: var(--primary-foreground);
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.14);
}

.button:hover { background: var(--primary-hover); }

@media (min-width: 640px) {
  header { padding: 0 28px; }

  .card {
    padding: 32px;
    border: 1px solid var(--border);
    border-radius: var(--radius-xl);
    background: var(--card);
    box-shadow: var(--elevation-lg);
    -webkit-backdrop-filter: blur(16px);
    backdrop-filter: blur(16px);
  }
}

@media (prefers-reduced-motion: reduce) {
  *, ::before, ::after { transition-duration: 0.01ms !important; }
}
`;

const logo = `<svg viewBox="0 0 224 224" aria-hidden="true"><path class="logo-agent" d="M0,168V80A80,80 0 0 1 160,80V128H128V80A48,48 0 0 0 32,80V168Z"/><path class="logo-jam" d="M224,56V144A80,80 0 0 1 64,144V96H96V144A48,48 0 0 0 192,144V56Z"/></svg>`;

export const wordmark = `<span class="wordmark" translate="no">${logo}<span>Agent<span class="jam">Jam</span></span></span>`;
