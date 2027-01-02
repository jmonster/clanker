# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["coreai-torch==0.4.4", "coreai-opt==0.5.0", "torch==2.13.0", "numpy==2.3.5", "pyyaml==6.0.3", "huggingface-hub==1.3.4"]
# ///
"""Build-machine tool: lays NVIDIA's Parakeet Unified (nvidia/parakeet-unified-en-0.6b) out for the Neural Engine of a Mac
on version 27, where Core AI runs it for NeuralSpeech.swift. Nothing here ships but what it writes.

usage: uv run export.py OUTPUT

OUTPUT gets encoder.aimodel, the encoder with 8-bit weights scaled per channel; decoder.f16, the prediction and joint
networks in half precision, in the order NeuralSpeech.swift reads them; and tokens.txt.

A window of the encoder is `features` [1, 1, 8 frames, 128], and it answers a frame of 1,024 values for each eight of them.
`past` says which feature frames lie beyond the recording and `heard` which frames of the answer it fills; they give what
the recording's own length gives. `sees` is what a query (last) may see of the keys: 0 for all, and less than -1,000 for
none. A layer's time goes up in steps of 64 frames, so the windows are 128, for live speech, and 384 of them.
"""
import math
import os
import shutil
import sys
import tarfile
from pathlib import Path

os.environ.setdefault("USE_OS_COREAI", "1")

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

WINDOWS, MELS = (128, 384), 128
FRAMES, WIDTH, HEADS, LAYERS = WINDOWS[-1], 1024, 8, 24
HEAD = WIDTH // HEADS
# What `past` holds beyond the recording. The filters it silences add up to 160 times their largest weight.
PAST = 2000
# What enters the first layer passes 1,100, and no other's values pass 150.
SIZES = [1 / 16] + [1 / 2] * (LAYERS - 1) + [1]
ROTATIONS = 160


def turns(frames):
    """The model scores two frames by a vector of the distance between them, sines and cosines of it whose fastest turns one
    radian a frame. A few evenly spaced speeds give all of those for the distances inside `frames`. A turn by the distance
    is one by the query's place and one back by the key's, so no table of distances is looked up and no row of scores is
    shifted against the next.

    Returns the speeds, and the matrix that makes from a layer's projection of the vectors what each speed's cosine, and
    then its sine, counts for."""
    far = np.arange(1 - frames, frames)[:, None]
    rate = np.exp(np.arange(0, WIDTH, 2) * -(math.log(10000) / WIDTH))
    vectors = np.stack([np.sin(far * rate), np.cos(far * rate)], -1).reshape(len(far), WIDTH)
    speeds = (np.arange(ROTATIONS) + 0.5) * (1.07 / (ROTATIONS - 0.5))
    waves = np.concatenate([np.cos(far * speeds), np.sin(far * speeds)], 1)
    parts = np.linalg.pinv(waves, rcond=1e-9) @ vectors
    off = np.abs(waves @ parts - vectors).max()
    assert off < 1e-5, off
    return torch.from_numpy(speeds), torch.from_numpy(parts)


def constant(value):
    return nn.Parameter(value.float().contiguous().clone(), requires_grad=False)


def conv(weight, bias=None, **options):
    """A convolution holding exactly these weights."""
    layer = nn.Conv2d(weight.shape[1] * options.get("groups", 1), weight.shape[0], weight.shape[2:], bias=bias is not None, **options)
    layer.weight = constant(weight)
    if bias is not None:
        layer.bias = constant(bias)
    return layer


class Product(nn.Module):
    """A product whose input channels count for very different amounts, the more so with the gain of the norm before it in
    its weight. 8 bits would not serve them alike, so each is evened out by a scale beside the weight."""

    def __init__(self, weight, bias):
        super().__init__()
        size = weight.square().mean(0).sqrt().clamp_min(1e-9)
        size = size / size.mean()
        self.scale, self.product = constant(size.view(1, -1, 1, 1)), conv((weight / size)[:, :, None, None], bias)

    def forward(self, x):
        return self.product(x * self.scale)


class Attention(nn.Module):
    """Attention whose scores also tell how far apart two frames are."""

    def __init__(self, w, after, size, speeds, parts):
        super().__init__()
        self.qkv = after("norm_self_att", [f"self_attn.linear_{name}" for name in "qkv"])
        self.out = Product(w["self_attn.linear_out.weight"] * size, w["self_attn.linear_out.bias"] * size)
        self.u, self.v = (constant(w[f"self_attn.pos_bias_{name}"].reshape(1, WIDTH, 1, 1)) for name in "uv")
        parts = parts @ w["self_attn.linear_pos.weight"].double().T
        # Head by head: the cosines' parts, then the sines'.
        self.parts = conv(parts.view(2 * ROTATIONS, HEADS, HEAD).transpose(0, 1).reshape(-1, HEAD, 1, 1), groups=HEADS)
        angle = speeds[:, None] * torch.arange(FRAMES)
        self.cos, self.sin = (constant(wave.view(1, ROTATIONS, 1, FRAMES)) for wave in (angle.cos(), angle.sin()))
        self.places = conv(torch.cat([angle.cos(), angle.sin()]).T[:, :, None, None])

    def forward(self, x, unseen):
        q, k, v = self.qkv(x).split(WIDTH, 1)
        frames = x.shape[-1]
        cos, sin = (wave[..., :frames] for wave in (self.cos, self.sin))
        a, b = self.parts((q + self.v) / HEAD**0.5).view(1, HEADS, 2 * ROTATIONS, frames).transpose(1, 2).split(ROTATIONS, 1)
        apart = F.conv2d(torch.cat([a * cos + b * sin, a * sin - b * cos], 1), self.places.weight[:frames]) + unseen
        q, k, v = (t.view(1, HEADS, HEAD, frames) for t in ((q + self.u) / HEAD**0.5, k, v))
        # Keys are channels: softmax over channels is the one the Neural Engine does fast, and a head at a time it does faster.
        heads = [v @ ((k.transpose(2, 3) @ q).transpose(1, 2) + apart).softmax(1).transpose(1, 2)
                 for q, k, v, apart in zip(*(t.split(1, 1) for t in (q, k, v)), apart.split(1, 2))]
        return self.out(torch.cat(heads, 1).reshape(1, WIDTH, 1, frames))


class Layer(nn.Module):
    """A layer whose input is `size` times the model's, and its answer `next` times, so that squares stay within half
    precision's range."""

    def __init__(self, w, size, next, *places):
        super().__init__()
        self.least = 1e-5 * size * size

        def after(norm, names):
            """The products of some names as one, with the gain and offset of the norm before them. A row whose weights sum to
            nothing gives the same for any value added to all channels, so the norm's mean need not be taken off."""
            weight = torch.cat([w[f"{name}.weight"].flatten(1) for name in names])
            bias = weight @ w[f"{norm}.bias"] + torch.cat([w[f"{name}.bias"] for name in names])
            weight = weight * w[f"{norm}.weight"]
            return Product(weight - weight.mean(1, keepdim=True), bias)

        down = lambda name, times: Product(w[f"{name}.weight"].flatten(1) * times, w[f"{name}.bias"] * times)
        self.up1, self.down1 = after("norm_feed_forward1", ["feed_forward1.linear1"]), down("feed_forward1.linear2", size / 2)
        self.up2, self.down2 = after("norm_feed_forward2", ["feed_forward2.linear1"]), down("feed_forward2.linear2", size / 2)
        self.attention = Attention(w, after, size, *places)
        self.gate = after("norm_conv", ["conv.pointwise_conv1"])
        gain = w["conv.batch_norm.weight"] / (w["conv.batch_norm.running_var"] + 1e-5).sqrt()
        offset = w["conv.batch_norm.bias"] + (w["conv.depthwise_conv.bias"] - w["conv.batch_norm.running_mean"]) * gain
        self.near = conv(w["conv.depthwise_conv.weight"][:, :, None] * gain.view(-1, 1, 1, 1), offset, padding=(0, 4), groups=WIDTH)
        self.mix = down("conv.pointwise_conv2", size)
        self.gain, self.offset = (constant(w[f"norm_out.{part}"].view(1, -1, 1, 1) * next) for part in ("weight", "bias"))

    def even(self, x):
        """Each frame over its deviation."""
        mean = x.mean(1, keepdim=True)
        return x * torch.rsqrt((x * x).mean(1, keepdim=True) - mean * mean + self.least)

    def forward(self, x, heard, unseen):
        x = x + self.down1(F.silu(self.up1(self.even(x))))
        x = x + self.attention(self.even(x), unseen)
        value, gate = self.gate(self.even(x)).split(WIDTH, 1)
        x = x + self.mix(F.silu(self.near(value * gate.sigmoid() * heard)))
        x = x + self.down2(F.silu(self.up2(self.even(x))))
        x = x - x.mean(1, keepdim=True)
        return x * torch.rsqrt((x * x).mean(1, keepdim=True) + self.least) * self.gain + self.offset


def beyond(weight, bias, stride=1, carry=True):
    """A filter that also takes `past` as its last channel: its answers beyond the recording are below nothing, for the ReLU
    after it to clear, where the offsets would fill them again. With `carry` its own last channel is `past` at its stride."""
    outputs, inputs, *kernel = weight.shape
    middle = [side // 2 for side in kernel]
    made = torch.zeros(outputs + carry, inputs + 1, *kernel)
    made[:outputs, :inputs] = weight
    made[(slice(outputs), inputs, *middle)] = -weight.abs().flatten(1).amax(1)
    if carry:
        made[(outputs, inputs, *middle)] = 1
        bias = F.pad(bias, (0, 1))
    return conv(made, bias, stride=stride, padding=middle)


class Encoder(nn.Module):
    def __init__(self, w):
        super().__init__()
        w = {key.removeprefix("encoder."): value.float() for key, value in w.items() if key.startswith("encoder.")}
        step = lambda index: (w[f"pre_encode.conv.{index}.weight"], w[f"pre_encode.conv.{index}.bias"])
        self.first = beyond(*step(0), stride=2)
        # `past` goes through the filters of one channel each as it is.
        same = torch.zeros(1, 1, 3, 3)
        same[..., 1, 1] = 1
        self.halve = nn.ModuleList(conv(torch.cat([weight, same]), F.pad(bias, (0, 1)), stride=2, padding=1, groups=257) for weight, bias in map(step, (2, 5)))
        self.mix = nn.ModuleList(beyond(*step(index), carry=index == 3) for index in (3, 6))
        # The model's own scale of what enters its layers, and this one's.
        into = WIDTH**0.5 * SIZES[0]
        self.into = Product(w["pre_encode.out.weight"] * into, w["pre_encode.out.bias"] * into)
        layer = lambda i: {key.removeprefix(f"layers.{i}."): value for key, value in w.items() if key.startswith(f"layers.{i}.")}
        places = turns(FRAMES)
        self.layers = nn.ModuleList(Layer(layer(i), SIZES[i], SIZES[i + 1], *places) for i in range(LAYERS))

    def forward(self, features, past, heard, sees):
        x = F.relu(self.first(torch.cat([features, past.expand(-1, -1, -1, MELS)], 1)))
        for halve, mix in zip(self.halve, self.mix):
            x = F.relu(mix(halve(x)))
        x = self.into(x.transpose(2, 3).reshape(1, -1, 1, heard.shape[-1]))
        for layer in self.layers:
            x = layer(x, heard, sees)
        return x


def told(window, valid, left=None, chunk=None, right=None):
    """What a window is told of a recording of `valid` feature frames and, live, of what each chunk of frames sees. `past`
    starts where a filter at the first half's frames first stands on nothing. NeuralSpeech.swift tells it the same."""
    past = (torch.arange(window * 8) >= (valid + 1) // 2 * 2).float() * PAST
    heard = torch.arange(window) < (valid + 7) // 8
    key, query = torch.arange(window)[:, None], torch.arange(window)[None]
    seen = heard[:, None].expand(window, window)
    if chunk:
        start = query // chunk * chunk
        seen = seen & (key >= start - left) & (key < start + chunk + right)
    return past.view(1, 1, -1, 1), heard.float().view(1, 1, 1, window), (seen.float() - 1).view(1, window, 1, window) * PAST


def weights(nemo):
    with tarfile.open(nemo) as parts:
        for part in parts:
            if part.name.endswith("model_weights.ckpt"):
                return torch.load(parts.extractfile(part), map_location="cpu", weights_only=True)


def decoder(w, path):
    """The prediction network's table, two LSTM layers (what comes in, what was kept, and both their offsets as one) and
    the joint network's three maps, each weight a row for each value it makes and its offsets after it."""
    lstm = "decoder.prediction.dec_rnn.lstm."
    values = [w["decoder.prediction.embed.weight"]]
    for at in (0, 1):
        values += [w[f"{lstm}weight_ih_l{at}"], w[f"{lstm}weight_hh_l{at}"], w[f"{lstm}bias_ih_l{at}"] + w[f"{lstm}bias_hh_l{at}"]]
    for name in ("enc", "pred", "joint_net.2"):
        values += [w[f"joint.{name}.weight"], w[f"joint.{name}.bias"]]
    path.write_bytes(b"".join(value.numpy().astype("<f2").tobytes() for value in values))


def tokens(nemo, path):
    with tarfile.open(nemo) as parts:
        config = next(part for part in parts if part.name.endswith("model_config.yaml"))
        import yaml

        path.write_text("\n".join(yaml.safe_load(parts.extractfile(config))["joint"]["vocabulary"]) + "\n")


def main(output):
    from huggingface_hub import hf_hub_download
    from coreai_opt.coreai_utils import CompressionGranularity, DType, quantize_weights
    from coreai_torch import TorchConverter, get_decomp_table

    torch.set_grad_enabled(False)
    nemo = hf_hub_download("nvidia/parakeet-unified-en-0.6b", "parakeet-unified-en-0.6b.nemo", revision="fe53cd885760c96b6a5f51a0bfd362cb4584a98b")
    w = weights(nemo)
    output.mkdir(parents=True, exist_ok=True)
    decoder(w, output / "decoder.f16")
    tokens(nemo, output / "tokens.txt")
    encoder = Encoder(w).eval().half()
    converter = TorchConverter(mode=TorchConverter.Mode.RELEASE)
    for window in WINDOWS:
        given = tuple(value.half() for value in (torch.zeros(1, 1, window * 8, MELS), *told(window, window * 8)))
        traced = torch.export.export(encoder, args=given).run_decompositions(get_decomp_table())
        converter.add_exported_program(traced, input_names=["features", "past", "heard", "sees"], output_names=["frames"], entrypoint_name=f"hear{window}")
    model = output / "encoder.aimodel"
    shutil.rmtree(model, ignore_errors=True)
    quantize_weights(converter.to_coreai(), DType.INT8, granularity=CompressionGranularity.PER_CHANNEL).save_asset(model)
    print(output)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(Path(sys.argv[1]))
