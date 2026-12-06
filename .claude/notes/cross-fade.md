# クロスフェードの経緯と計測値

`.claude/rules/cross-fade.md` から移した経緯・数値。自動では読み込まれない。触る箇所の節だけ読む。
仕組みは `docs/logic/cross-fade.md`、利用者向けの計測は `docs/logic/performance.md` のクロスフェードの節。

## 確認結果

- InstancedLod: glTF ビューアの InstancedMesh グリッドで 50 / 50 / 0%、プログラム数 9 → 9（影あり 13 → 13）。
- WebGPU: `?renderer=webgpu`（ブラウザペインの Chromium で WebGPU バックエンド）で AutoLod / InstancedLod とも
  50 / 50 / 0%。HLOD ビューアでも 50 / 50 / 0%（アトラス版 173 個を含む）。
  - WebGPU の読み戻しは、render 直後に同じタスク内で canvas を 2D canvas に drawImage して getImageData。
  - 影だけの画素比較（layers で本体を隠す）は差が出ず判定できなかった。代わりに、片方のレベルを見えない大きさにして
    影の中の地面の明るさを測ると、フェードに対して線形（78→129）。
- 影あり（PCF）の事前コンパイルは街で 510 + 影 60 マテリアル。最初のフェードでプログラムは増えない
  （街 9 → 9、glTF ビューア 12 → 12）。

## 経緯

- WebGPU のシャドウパスで `materialReference` が影用マテリアルを参照し、`lodFade` が undefined になって
  `NodeUniformsGroup.updateVector2` で落ちた（影あり・`autoUpdate` のままフェードすると再現）→ `fadeReference`。
- `compileAsync` はプログラム生成を同期的に行う。
- 一時メッシュに元マテリアル（`base`）を付ける前は、まだ描かれていないレベル・proxy（焼き込み・アトラス版）の
  プログラムが最初のフェードで 1 つ増えていた。
- `_depthMaterial` の packing を `REVISION` で合わせる前は、r170 で depth プログラムが 1 つ漏れた
  （`npm pack three@0.x` で r181 / r182 の境を確認）。
- `layoutKey`（属性名・color の要素数・morph・メッシュ種別）は近似。

### プログラムの漏れ

- 影の一時メッシュを空の Scene でコンパイルしていた → ライトなしでシャドウ関連の define が違い 1 つ漏れた。
- 共有セットに map を写していた → uv ありのプログラムが 1 つ漏れた（`pinNull` で解決）。
- VSM で side を反転していた → depth プログラムが 1 つ漏れた（16→17、修正後 16→16）。
- 0.3 より前はクローンだけをコンパイルしていた → 描いていないレベル / proxy の元マテリアルと、フェードしていない
  影の素の depth が漏れた（確認用シーンで LoD 12→13、HLOD 16→17。修正後 13→13、17→17。r170 / r187 とも）。
  examples ではレベルがすでに描かれているので再現しない（確認は、最初に一部のレベルだけを描いたシーンで行う）。

### 採用しなかった案

- 一時メッシュを 1x1 のシザーで実際に描いてドライバ側の準備まで済ませる案は、メインスレッドで 70〜450 ms かかり
  最初のフレームはほとんど速くならなかった。
