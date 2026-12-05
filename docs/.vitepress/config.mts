import { defineConfig, postcssIsolateStyles, type DefaultTheme } from 'vitepress';

// English is the root locale (/), Japanese is under /ja/. Every page exists in both; see
// .claude/rules/docs-site.md.

function jaSidebar(): DefaultTheme.Sidebar {
  return [
    { text: 'ホーム', link: '/ja/' },
    {
      text: 'ガイド',
      items: [
        { text: 'はじめに', link: '/ja/guide/getting-started' },
        { text: 'メッシュ LoD', link: '/ja/guide/mesh-lod' },
        { text: 'HLOD', link: '/ja/guide/hlod' },
        { text: 'クロスフェード', link: '/ja/guide/cross-fade' },
        { text: '保存と中断', link: '/ja/guide/saving' },
        { text: 'バンドラと Worker', link: '/ja/guide/bundlers' },
        { text: 'WebGPU', link: '/ja/guide/webgpu' },
        { text: '0.3 への移行', link: '/ja/guide/migration' },
      ],
    },
    {
      text: 'ロジック解説',
      items: [
        { text: '全体像', link: '/ja/logic/overview' },
        { text: '簡略化と Worker', link: '/ja/logic/simplification' },
        { text: '画面上の誤差と切り替え距離', link: '/ja/logic/screen-space-error' },
        { text: 'HLOD の構築と選択', link: '/ja/logic/hlod' },
        { text: 'クロスフェードと影', link: '/ja/logic/cross-fade' },
        { text: '保存データの形式', link: '/ja/logic/saved-data' },
        { text: '計測結果', link: '/ja/logic/performance' },
      ],
    },
    { text: 'API リファレンス', link: '/ja/api' },
    { text: 'Examples', link: '/ja/examples' },
    { text: '制限事項', link: '/ja/limitations' },
    { text: '用語集', link: '/ja/glossary' },
  ];
}

function enSidebar(): DefaultTheme.Sidebar {
  return [
    { text: 'Home', link: '/' },
    {
      text: 'Guide',
      items: [
        { text: 'Getting started', link: '/guide/getting-started' },
        { text: 'Mesh LoD', link: '/guide/mesh-lod' },
        { text: 'HLOD', link: '/guide/hlod' },
        { text: 'Cross-fade', link: '/guide/cross-fade' },
        { text: 'Saving and cancelling', link: '/guide/saving' },
        { text: 'Bundlers and workers', link: '/guide/bundlers' },
        { text: 'WebGPU', link: '/guide/webgpu' },
        { text: 'Migrating to 0.3', link: '/guide/migration' },
      ],
    },
    {
      text: 'How it works',
      items: [
        { text: 'Overview', link: '/logic/overview' },
        { text: 'Simplification and workers', link: '/logic/simplification' },
        { text: 'Screen-space error', link: '/logic/screen-space-error' },
        { text: 'Building and selecting HLOD', link: '/logic/hlod' },
        { text: 'Cross-fade and shadows', link: '/logic/cross-fade' },
        { text: 'Saved data format', link: '/logic/saved-data' },
        { text: 'Performance', link: '/logic/performance' },
      ],
    },
    { text: 'API reference', link: '/api' },
    { text: 'Examples', link: '/examples' },
    { text: 'Limitations', link: '/limitations' },
    { text: 'Glossary', link: '/glossary' },
  ];
}

// GitHub Pages serves a project site under /<repository>/. scripts/build-docs.js passes the
// base with --base; this default is used by `vitepress dev`.
export default defineConfig({
  title: 'three-auto-lod',
  base: '/three-auto-lod/',
  cleanUrls: true,
  lastUpdated: true,
  // Examples are built separately into <outDir>/examples (scripts/build-docs.js).
  ignoreDeadLinks: [/\/examples\//],
  // Keep the doc styles (lists, links, headings) out of `.vp-raw` blocks, such as the home
  // components embedded in docs/index.md. Only vp-doc.css: isolating base.css too would drop the
  // theme's reset there and bring back the browser's list bullets and link underlines.
  vite: {
    css: { postcss: { plugins: [postcssIsolateStyles({ includeFiles: [/vp-doc\.css/] })] } },
  },
  locales: {
    root: {
      label: 'English',
      lang: 'en',
      description: 'Automatic LoD / HLOD generation for three.js objects',
      themeConfig: {
        nav: [
          { text: 'Guide', link: '/guide/getting-started' },
          { text: 'How it works', link: '/logic/overview' },
          { text: 'API', link: '/api' },
          { text: 'Examples', link: '/examples' },
        ],
        sidebar: enSidebar(),
        outline: { level: [2, 3] },
        lastUpdated: { text: 'Last updated' },
      },
    },
    ja: {
      label: '日本語',
      lang: 'ja',
      link: '/ja/',
      description: 'three.js オブジェクトの LoD / HLOD を自動生成するライブラリ',
      themeConfig: {
        nav: [
          { text: 'ガイド', link: '/ja/guide/getting-started' },
          { text: 'ロジック', link: '/ja/logic/overview' },
          { text: 'API', link: '/ja/api' },
          { text: 'Examples', link: '/ja/examples' },
        ],
        sidebar: jaSidebar(),
        outline: { level: [2, 3], label: '目次' },
        docFooter: { prev: '前のページ', next: '次のページ' },
        lastUpdated: { text: '最終更新' },
        langMenuLabel: '言語',
        returnToTopLabel: 'トップへ戻る',
        sidebarMenuLabel: 'メニュー',
        darkModeSwitchLabel: '外観',
      },
    },
  },
  themeConfig: {
    search: {
      provider: 'local',
      options: {
        locales: {
          ja: {
            translations: {
              button: { buttonText: '検索', buttonAriaLabel: '検索' },
              modal: {
                noResultsText: '見つかりませんでした',
                resetButtonTitle: 'リセット',
                footer: { selectText: '選択', navigateText: '移動', closeText: '閉じる' },
              },
            },
          },
        },
      },
    },
    footer: { message: 'Released under the MIT License.' },
  },
});
