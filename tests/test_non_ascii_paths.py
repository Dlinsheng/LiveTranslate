from importlib import resources
from io import BytesIO
from pathlib import Path

import numpy as np
import pytest
import torch

import model_manager
from vad_processor import VADProcessor


@pytest.fixture
def model_dir(tmp_path):
    directory = tmp_path / "模型(测试)"
    directory.mkdir()
    return directory


@pytest.fixture
def silero_bytes():
    return resources.files("silero_vad.data").joinpath("silero_vad.jit").read_bytes()


def test_bundled_silero_inference(model_dir, silero_bytes, monkeypatch):
    (model_dir / "silero_vad.jit").write_bytes(silero_bytes)
    monkeypatch.setattr(resources, "files", lambda package: model_dir)
    # Catch the filename regression on platforms where the native fopen works too.
    jit_load = torch.jit.load

    def load_stream(stream, *, map_location):
        assert stream.readable() and stream.seekable()
        assert map_location == torch.device("cpu")
        return jit_load(stream, map_location=map_location)

    monkeypatch.setattr(torch.jit, "load", load_stream)
    with torch.enable_grad():
        vad = VADProcessor()
        assert torch.is_grad_enabled()
    assert vad.mode == "silero" and not vad._model.training
    silence = np.zeros(512, dtype=np.float32)
    assert vad.process_chunk(silence) is None
    first = vad.last_confidence
    assert 0 < first < 1
    vad._model.reset_states()
    vad.process_chunk(silence)
    assert vad.last_confidence == pytest.approx(first)


@pytest.mark.parametrize(
    "resource_dir", ["src/silero_vad/data", "files", None],
    ids=["cached-hub", "older-hub-layout", "cold-hub"],
)
def test_hub_fallback(model_dir, silero_bytes, monkeypatch, resource_dir):
    hub = model_dir / "torch" / "hub"
    monkeypatch.setattr(model_manager, "MODELS_DIR", model_dir)
    monkeypatch.setattr(model_manager, "_has_silero_pkg", lambda: False)
    monkeypatch.setattr(torch.hub, "get_dir", lambda: str(hub))
    if resource_dir:
        jit_file = hub / "snakers4_silero-vad_master" / resource_dir / "silero_vad.jit"
        jit_file.parent.mkdir(parents=True)
        jit_file.write_bytes(silero_bytes)

    downloads = []

    def download(url, dst, *, hash_prefix):
        downloads.append(url)
        Path(dst).write_bytes(silero_bytes)

    monkeypatch.setattr(torch.hub, "download_url_to_file", download)
    assert model_manager.is_silero_cached() == bool(resource_dir)
    model_manager.download_silero()
    assert model_manager.is_silero_cached()
    vad = VADProcessor()
    vad.process_chunk(np.zeros(512, dtype=np.float32))
    assert 0 < vad.last_confidence < 1
    assert len(downloads) == (0 if resource_dir else 1)


def test_sensevoice_sentencepiece_roundtrip(model_dir):
    import sentencepiece
    from asr_sensevoice import LiveTranslateSentencepiecesTokenizer

    # Train a tiny real tokenizer in memory. No model download is needed.
    buffer = BytesIO()
    sentencepiece.SentencePieceTrainer.train(
        sentence_iterator=iter(["hello world", "hello again"]),
        model_writer=buffer,
        normalization_rule_name="identity",
        vocab_size=24,
        hard_vocab_limit=False,
    )
    path = model_dir / "分词.model"
    path.write_bytes(buffer.getvalue())
    tokenizer = LiveTranslateSentencepiecesTokenizer(bpemodel=path)
    assert tokenizer.decode(tokenizer.encode("hello world")) == "hello world"
