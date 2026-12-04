import { defineConfig, type DefaultTheme } from 'vitepress';

// Japanese is the root locale (/), English is under /en/. Every page exists in both; see
// .claude/rules/docs-site.md.

function jaSidebar(): DefaultTheme.Sidebar {
  return [
    { text: 'ホーム', link: '/' },
    {
      text: 'ガイド',
      items: [
        { text: 'はじめに', link: '/guide/getting-started' },
        { text: 'メッシュ LoD', link: '/guide/mesh-lod' },
        { text: 'HLOD', link: '/guide/hlod' },
        { text: 'クロスフェード', link: '/guide/cross-fade' },
        { text: '保存と中断', link: '/guide/saving' },
        { text: 'バンドラと Worker', link: '/guide/bundlers' },
        { text: 'WebGPU', link: '/guide/webgpu' },
      ],
    },
    {
      text: 'ロジック解説',
      items: [
        { text: '全体像', link: '/logic/overview' },
        { text: '簡略化と Worker', link: '/logic/simplification' },
        { text: '画面上の誤差と切り替え距離', link: '/logic/screen-space-error' },
        { text: 'HLOD の構築と選択', link: '/logic/hlod' },
        { text: 'クロスフェードと影', link: '/logic/cross-fade' },
        { text: '計測結果', link: '/logic/performance' },
      ],
    },
    { text: 'API リファレンス', link: '/api' },
    { text: 'Examples', link: '/examples' },
    { text: '制限事項', link: '/limitations' },
    { text: '用語集', link: '/glossary' },
  ];
}

function enSidebar(): DefaultTheme.Sidebar {
  return [
    { text: 'Home', link: '/en/' },
    {
      text: 'Guide',
      items: [
        { text: 'Getting started', link: '/en/guide/getting-started' },
        { text: 'Mesh LoD', link: '/en/guide/mesh-lod' },
        { text: 'HLOD', link: '/en/guide/hlod' },
        { text: 'Cross-fade', link: '/en/guide/cross-fade' },
        { text: 'Saving and cancelling', link: '/en/guide/saving' },
        { text: 'Bundlers and workers', link: '/en/guide/bundlers' },
        { text: 'WebGPU', link: '/en/guide/webgpu' },
      ],
    },
    {
      text: 'How it works',
      items: [
        { text: 'Overview', link: '/en/logic/overview' },
        { text: 'Simplification and workers', link: '/en/logic/simplification' },
        { text: 'Screen-space error', link: '/en/logic/screen-space-error' },
        { text: 'Building and selecting HLOD', link: '/en/logic/hlod' },
        { text: 'Cross-fade and shadows', link: '/en/logic/cross-fade' },
        { text: 'Performance', link: '/en/logic/performance' },
      ],
    },
    { text: 'API reference', link: '/en/api' },
    { text: 'Examples', link: '/en/examples' },
    { text: 'Limitations', link: '/en/limitations' },
    { text: 'Glossary', link: '/en/glossary' },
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
  locales: {
    root: {
      label: '日本語',
      lang: 'ja',
      description: 'three.js オブジェクトの LoD / HLOD を自動生成するライブラリ',
      themeConfig: {
        nav: [
          { text: 'ガイド', link: '/guide/getting-started' },
          { text: 'ロジック', link: '/logic/overview' },
          { text: 'API', link: '/api' },
          { text: 'Examples', link: '/examples' },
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
    en: {
      label: 'English',
      lang: 'en',
      link: '/en/',
      description: 'Automatic LoD / HLOD generation for three.js objects',
      themeConfig: {
        nav: [
          { text: 'Guide', link: '/en/guide/getting-started' },
          { text: 'How it works', link: '/en/logic/overview' },
          { text: 'API', link: '/en/api' },
          { text: 'Examples', link: '/en/examples' },
        ],
        sidebar: enSidebar(),
        outline: { level: [2, 3] },
        lastUpdated: { text: 'Last updated' },
      },
    },
  },
  themeConfig: {
    search: {
      provider: 'local',
      options: {
        locales: {
          root: {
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
