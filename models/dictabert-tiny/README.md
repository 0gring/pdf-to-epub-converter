# DictaBERT-tiny (ONNX scorer)

This folder contains a converted copy of **DictaBERT-tiny** by DICTA (the Israel Center for Text Analysis):
https://huggingface.co/dicta-il/dictabert-tiny, licensed under
[Creative Commons Attribution 4.0](https://creativecommons.org/licenses/by/4.0/).

> Shmidman, S., Shmidman, A., Koppel, M. *DictaBERT: A State-of-the-Art BERT Suite for Modern Hebrew*, 2023.
> https://arxiv.org/abs/2308.16687

## Changes made for this project
- Exported to ONNX (opset 17) with a small wrapper. Instead of returning predictions for the whole vocabulary at
  every position, the model takes one masked position and one target token per row and returns
  `log P(target | context)`. The encoder, prediction head and weights are unchanged.
- Weights quantised to 8 bits (ONNX Runtime dynamic quantisation, `QInt8`). `scorer_q8.onnx` is the result.
- `vocab.txt` is the model's WordPiece vocabulary, extracted from its `tokenizer.json`, one token per line in id
  order.

The converter uses this model to choose between spellings that OCR hesitated about (see `context-correct.js`).
