import { defineConfig } from 'vitepress';

// GitHub Pages serves a project site under /<repository>/. scripts/build-docs.js passes the
// base with --base; this default is used by `vitepress dev`.
export default defineConfig({
  lang: 'ja',
  title: 'three-auto-lod',
  description: 'three.js オブジェクトの LoD / HLOD を自動生成するライブラリ',
  base: '/three-auto-lod/',
  cleanUrls: true,
  lastUpdated: true,
  // Examples are built separately into <outDir>/examples (scripts/build-docs.js).
  ignoreDeadLinks: [/\/examples\//],
  themeConfig: {
    nav: [
      { text: 'ガイド', link: '/guide/getting-started' },
      { text: 'ロジック', link: '/logic/overview' },
      { text: 'API', link: '/api' },
      { text: 'Examples', link: '/examples' },
    ],
    sidebar: [
      { text: 'ホーム', link: '/' },
      {
        text: 'ガイド',
        items: [
          { text: 'はじめに', link: '/guide/getting-started' },
          { text: 'メッシュ LoD', link: '/guide/mesh-lod' },
          { text: 'HLOD', link: '/guide/hlod' },
          { text: 'クロスフェード', link: '/guide/cross-fade' },
          { text: 'バンドラと Worker', link: '/guide/bundlers' },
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
    ],
    outline: { level: [2, 3], label: '目次' },
    docFooter: { prev: '前のページ', next: '次のページ' },
    lastUpdated: { text: '最終更新' },
    search: { provider: 'local' },
    footer: { message: 'Released under the MIT License.' },
  },
});
