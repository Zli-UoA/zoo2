//! 通話の AI ノイズ除去（高品質）。DeepFilterNet3 の推論を AudioWorklet から 1 フレームずつ呼ぶ。
//!
//! モデル（上流の `DeepFilterNet3_onnx.tar.gz`）は wasm に埋め込まず、使うときに渡す。

use df::tract::{DfParams, DfTract, RuntimeParams};
use ndarray::{ArrayView2, ArrayViewMut2};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct DeepFilter {
    model: DfTract,
}

#[wasm_bindgen]
impl DeepFilter {
    /// `model` はモデルの tar.gz、`atten_lim_db` は抑える量の上限（dB、100 で上限なし）。
    #[wasm_bindgen(constructor)]
    pub fn new(model: &[u8], atten_lim_db: f32) -> Result<DeepFilter, JsError> {
        let params = DfParams::from_bytes(model).map_err(to_js)?;
        let runtime = RuntimeParams::default_with_ch(1).with_atten_lim(atten_lim_db);
        let model = DfTract::new(params, &runtime).map_err(to_js)?;
        Ok(DeepFilter { model })
    }

    /// 1 回の `process` で扱うサンプル数（48kHz で 480 = 10ms）。
    #[wasm_bindgen(getter, js_name = frameLength)]
    pub fn frame_length(&self) -> usize {
        self.model.hop_size
    }

    /// `input` の 1 フレームを処理して `output` に書く。どちらも `frameLength` の長さ。
    pub fn process(&mut self, input: &[f32], output: &mut [f32]) -> Result<(), JsError> {
        let hop = self.model.hop_size;
        if input.len() != hop || output.len() != hop {
            return Err(JsError::new("frame length mismatch"));
        }
        let noisy = ArrayView2::from_shape((1, hop), input).map_err(to_js)?;
        let enhanced = ArrayViewMut2::from_shape((1, hop), output).map_err(to_js)?;
        self.model.process(noisy, enhanced).map_err(to_js)?;
        Ok(())
    }
}

fn to_js(error: impl std::fmt::Display) -> JsError {
    JsError::new(&error.to_string())
}
