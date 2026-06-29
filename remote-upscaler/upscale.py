#!/usr/bin/env python3
"""VibeStream Real-ESRGAN CUDA upscaler — standalone, no realesrgan/basicsr package needed."""
import sys, os, glob, time, argparse, threading, queue

import torch
import numpy as np
import cv2
from torch import nn
import torch.nn.functional as F


# ---- RRDBNet (RealESRGAN_x4plus) ----

class ResidualDenseBlock(nn.Module):
    def __init__(self, nf=64, gc=32):
        super().__init__()
        self.conv1 = nn.Conv2d(nf, gc, 3, 1, 1)
        self.conv2 = nn.Conv2d(nf + gc, gc, 3, 1, 1)
        self.conv3 = nn.Conv2d(nf + 2 * gc, gc, 3, 1, 1)
        self.conv4 = nn.Conv2d(nf + 3 * gc, gc, 3, 1, 1)
        self.conv5 = nn.Conv2d(nf + 4 * gc, nf, 3, 1, 1)
        self.lrelu = nn.LeakyReLU(negative_slope=0.2, inplace=True)

    def forward(self, x):
        x1 = self.lrelu(self.conv1(x))
        x2 = self.lrelu(self.conv2(torch.cat((x, x1), 1)))
        x3 = self.lrelu(self.conv3(torch.cat((x, x1, x2), 1)))
        x4 = self.lrelu(self.conv4(torch.cat((x, x1, x2, x3), 1)))
        x5 = self.conv5(torch.cat((x, x1, x2, x3, x4), 1))
        return x5 * 0.2 + x

class RRDB(nn.Module):
    def __init__(self, nf=64, gc=32):
        super().__init__()
        self.rdb1 = ResidualDenseBlock(nf, gc)
        self.rdb2 = ResidualDenseBlock(nf, gc)
        self.rdb3 = ResidualDenseBlock(nf, gc)

    def forward(self, x):
        out = self.rdb1(x)
        out = self.rdb2(out)
        out = self.rdb3(out)
        return out * 0.2 + x

class RRDBNet(nn.Module):
    def __init__(self, in_nc=3, out_nc=3, nf=64, nb=23, gc=32, scale=4):
        super().__init__()
        self.scale = scale
        self.conv_first = nn.Conv2d(in_nc, nf, 3, 1, 1)
        self.body = nn.Sequential(*[RRDB(nf, gc) for _ in range(nb)])
        self.conv_body = nn.Conv2d(nf, nf, 3, 1, 1)
        self.conv_up1 = nn.Conv2d(nf, nf, 3, 1, 1)
        self.conv_up2 = nn.Conv2d(nf, nf, 3, 1, 1)
        self.conv_hr = nn.Conv2d(nf, nf, 3, 1, 1)
        self.conv_last = nn.Conv2d(nf, out_nc, 3, 1, 1)
        self.lrelu = nn.LeakyReLU(negative_slope=0.2, inplace=True)

    def forward(self, x):
        feat = self.conv_first(x)
        body_feat = self.conv_body(self.body(feat))
        feat = feat + body_feat
        feat = self.lrelu(self.conv_up1(F.interpolate(feat, scale_factor=2, mode='nearest')))
        feat = self.lrelu(self.conv_up2(F.interpolate(feat, scale_factor=2, mode='nearest')))
        return self.conv_last(self.lrelu(self.conv_hr(feat)))


# ---- SRVGGNet (realesr-animevideov3 / realesr-general) — ~10x faster ----

class SRVGGNetCompact(nn.Module):
    def __init__(self, in_nc=3, out_nc=3, nf=64, nb=16, upscale=4, act_type='prelu'):
        super().__init__()
        self.upscale = upscale
        self.body = nn.ModuleList()
        self.body.append(nn.Conv2d(in_nc, nf, 3, 1, 1))
        if act_type == 'prelu':
            self.body.append(nn.PReLU(num_parameters=nf))
        else:
            self.body.append(nn.LeakyReLU(negative_slope=0.1, inplace=True))
        for _ in range(nb):
            self.body.append(nn.Conv2d(nf, nf, 3, 1, 1))
            if act_type == 'prelu':
                self.body.append(nn.PReLU(num_parameters=nf))
            else:
                self.body.append(nn.LeakyReLU(negative_slope=0.1, inplace=True))
        self.body.append(nn.Conv2d(nf, out_nc * (upscale ** 2), 3, 1, 1))
        self.upsampler = nn.PixelShuffle(upscale)

    def forward(self, x):
        out = x
        for layer in self.body:
            out = layer(out)
        out = self.upsampler(out)
        # Skip connection: add nearest-neighbor upscaled input
        base = F.interpolate(x, scale_factor=self.upscale, mode='nearest')
        return out + base


def load_model(model_path, model_name):
    """Load model from .pth weights, auto-detecting architecture."""
    state_dict = torch.load(model_path, map_location='cpu', weights_only=True)
    if 'params_ema' in state_dict:
        state_dict = state_dict['params_ema']
    elif 'params' in state_dict:
        state_dict = state_dict['params']

    # Detect architecture from keys
    is_srvgg = any('body.0.weight' in k for k in state_dict.keys()) and not any('rdb' in k for k in state_dict.keys())

    if is_srvgg:
        # Count conv weight keys (4D tensors only — skip PReLU which are 1D)
        conv_keys = [k for k in state_dict.keys()
                     if k.startswith('body.') and k.endswith('.weight')
                     and len(state_dict[k].shape) == 4]
        total_convs = len(conv_keys)
        nb = total_convs - 2  # minus input conv and output conv
        nf = state_dict['body.0.weight'].shape[0]
        print(f'ARCH: SRVGGNetCompact (nf={nf}, nb={nb}) — fast', flush=True)
        model = SRVGGNetCompact(in_nc=3, out_nc=3, nf=nf, nb=nb, upscale=4)
    else:
        body_keys = [k for k in state_dict.keys() if k.startswith('body.') and k.endswith('.rdb1.conv1.weight')]
        nb = len(body_keys) or 23
        nf = state_dict['conv_first.weight'].shape[0]
        gc = state_dict.get('body.0.rdb1.conv1.weight', torch.zeros(32)).shape[0]
        print(f'ARCH: RRDBNet (nf={nf}, nb={nb}, gc={gc}) — high quality', flush=True)
        model = RRDBNet(in_nc=3, out_nc=3, nf=nf, nb=nb, gc=gc, scale=4)

    model.load_state_dict(state_dict, strict=False)
    model.eval()
    return model


def upscale_frame_rgb(model, rgb, device, half=True):
    """Upscale a single RGB uint8 numpy array (H,W,3) and return RGB uint8."""
    img_t = torch.from_numpy(rgb).permute(2, 0, 1).float() / 255.0
    img_t = img_t.unsqueeze(0).to(device)
    if half:
        img_t = img_t.half()
    with torch.no_grad():
        output = model(img_t)
    output = output.squeeze(0).float().clamp(0, 1).cpu().numpy()
    output = (output * 255.0).round().astype(np.uint8)
    return output.transpose(1, 2, 0)


def run_pipe(args, model, device, use_half):
    """Stream mode: read raw RGB24 from stdin, upscale, write raw RGB24 to stdout.
    All status/progress output goes to stderr (stdout is the data pipe)."""
    w, h = args.width, args.height
    frame_bytes = w * h * 3
    out_w, out_h = w * 4, h * 4  # model native 4x
    if args.scale < 4:
        out_w, out_h = w * args.scale, h * args.scale

    total = args.frames or 0
    log = lambda msg: print(msg, file=sys.stderr, flush=True)

    # On Windows, ensure binary mode for stdin/stdout
    if sys.platform == 'win32':
        import msvcrt
        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer

    log(f'PIPE: {w}x{h} -> {out_w}x{out_h} (scale={args.scale}, frames={total})')

    # Pre-allocate a CUDA tensor for input to avoid repeated allocation
    input_tensor = torch.empty(1, 3, h, w, dtype=torch.float16 if use_half else torch.float32, device=device)

    done = 0
    start = time.time()

    while True:
        # Read one raw RGB24 frame
        raw = b''
        while len(raw) < frame_bytes:
            chunk = stdin.read(frame_bytes - len(raw))
            if not chunk:
                break
            raw += chunk
        if len(raw) < frame_bytes:
            break  # EOF or incomplete frame

        # Convert to tensor directly — no cv2 decode needed
        frame = np.frombuffer(raw, dtype=np.uint8).reshape(h, w, 3)
        # RGB uint8 → float tensor on GPU
        input_tensor.copy_(torch.from_numpy(frame).permute(2, 0, 1).unsqueeze(0).to(dtype=input_tensor.dtype))

        with torch.no_grad():
            output = model(input_tensor)

        # Tensor → RGB uint8
        out_np = output.squeeze(0).float().clamp(0, 1).mul(255).round().byte().cpu().numpy()
        out_frame = out_np.transpose(1, 2, 0)  # CHW -> HWC

        # Downscale if needed (model outputs 4x, user wants less)
        if args.scale < 4:
            out_frame = cv2.resize(out_frame, (out_w, out_h), interpolation=cv2.INTER_LANCZOS4)

        # Write raw RGB24 to stdout
        stdout.write(out_frame.tobytes())

        done += 1
        if total > 0 and done % 5 == 0:
            pct = (done / total) * 100
            elapsed = time.time() - start
            fps = done / elapsed
            eta = int((total - done) / fps) if fps > 0 else 0
            log(f'PROGRESS: {pct:.1f}% {done}/{total} ETA:{eta}s FPS:{fps:.1f}')

    stdout.flush()
    elapsed = time.time() - start
    fps = done / elapsed if elapsed > 0 else 0
    log(f'DONE: {done} frames in {elapsed:.1f}s ({fps:.1f} fps)')


def run_files(args, model, device, use_half):
    """File mode: read PNGs from input dir, write to output dir (legacy fallback)."""
    frames = sorted(glob.glob(os.path.join(args.input, '*.png')))
    total = len(frames)
    if total == 0:
        print('ERROR: No PNG frames found', flush=True)
        sys.exit(1)

    num_readers = min(4, max(1, os.cpu_count() // 2))
    num_writers = min(4, max(1, os.cpu_count() // 2))
    print(f'FRAMES: {total} (readers={num_readers}, writers={num_writers})', flush=True)

    read_q = queue.Queue(maxsize=num_readers * 2)
    write_q = queue.Queue(maxsize=num_writers * 2)
    done_count = [0]
    done_lock = threading.Lock()
    start = time.time()

    def reader_worker():
        for i, fpath in enumerate(frames):
            img = cv2.imread(fpath, cv2.IMREAD_UNCHANGED)
            read_q.put((i, fpath, img))
        read_q.put(None)

    def writer_worker():
        while True:
            item = write_q.get()
            if item is None:
                write_q.task_done()
                break
            i, out_path, output = item
            cv2.imwrite(out_path, output)
            with done_lock:
                done_count[0] += 1
                done = done_count[0]
            pct = (done / total) * 100
            elapsed = time.time() - start
            eta = (elapsed / done) * (total - done)
            print(f'PROGRESS: {pct:.1f}% {done}/{total} ETA:{eta:.0f}s', flush=True)
            write_q.task_done()

    reader = threading.Thread(target=reader_worker, daemon=True)
    reader.start()
    writers = []
    for _ in range(num_writers):
        t = threading.Thread(target=writer_worker, daemon=True)
        t.start()
        writers.append(t)

    while True:
        item = read_q.get()
        if item is None:
            break
        i, frame_path, img = item
        if img is None:
            print(f'WARNING: Could not read {frame_path}', flush=True)
            continue
        output = upscale_frame_rgb(model, img[:, :, ::-1].copy(), device, half=use_half)
        # Convert RGB back to BGR for cv2
        output = output[:, :, ::-1].copy()
        if args.scale < 4:
            oh, ow = img.shape[:2]
            output = cv2.resize(output, (ow * args.scale, oh * args.scale), interpolation=cv2.INTER_LANCZOS4)
        out_path = os.path.join(args.output, os.path.basename(frame_path))
        write_q.put((i, out_path, output))

    for _ in writers:
        write_q.put(None)
    for t in writers:
        t.join()

    elapsed = time.time() - start
    print(f'DONE: {total} frames in {elapsed:.1f}s ({total/elapsed:.1f} fps)', flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('-i', '--input', default='')
    parser.add_argument('-o', '--output', default='')
    parser.add_argument('-s', '--scale', type=int, default=2)
    parser.add_argument('-n', '--model', default='realesr-animevideov3')
    parser.add_argument('--fp32', action='store_true')
    # Pipe mode args
    parser.add_argument('--pipe', action='store_true', help='Stream raw RGB24 via stdin/stdout')
    parser.add_argument('-W', '--width', type=int, default=0)
    parser.add_argument('-H', '--height', type=int, default=0)
    parser.add_argument('--frames', type=int, default=0, help='Total frame count for progress')
    args = parser.parse_args()

    # In pipe mode, stdout is the data pipe — all status goes to stderr
    if args.pipe:
        import builtins
        _orig_print = builtins.print
        def _stderr_print(*a, **kw):
            kw['file'] = sys.stderr
            kw.setdefault('flush', True)
            _orig_print(*a, **kw)
        builtins.print = _stderr_print

    device = 'cuda' if torch.cuda.is_available() else 'cpu'
    print(f'DEVICE: {device}', flush=True)
    if device == 'cuda':
        print(f'GPU: {torch.cuda.get_device_name(0)}', flush=True)
    if device == 'cpu':
        print('WARNING: CUDA not available, falling back to CPU (very slow)', flush=True)

    use_half = not args.fp32 and device == 'cuda'

    # Find model weights
    weights_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'weights')
    model_path = os.path.join(weights_dir, f'{args.model}.pth')
    if not os.path.exists(model_path):
        print(f'ERROR: Model weights not found at {model_path}', flush=True)
        sys.exit(1)

    print(f'MODEL: {args.model} (scale={args.scale}, half={use_half})', flush=True)
    model = load_model(model_path, args.model)
    model = model.to(device)
    if use_half:
        model = model.half()

    # Warmup — first inference is slow due to CUDA kernel initialization
    warmup_h = args.height if args.pipe and args.height > 0 else 64
    warmup_w = args.width if args.pipe and args.width > 0 else 64
    print(f'WARMUP: {warmup_w}x{warmup_h}...', flush=True)
    dummy = torch.randn(1, 3, warmup_h, warmup_w).to(device)
    if use_half: dummy = dummy.half()
    with torch.no_grad(): model(dummy)
    del dummy
    if device == 'cuda': torch.cuda.empty_cache()
    print('WARMUP: done', flush=True)

    if args.pipe:
        if args.width <= 0 or args.height <= 0:
            print('ERROR: --pipe requires --width and --height', flush=True)
            sys.exit(1)
        run_pipe(args, model, device, use_half)
    else:
        if not args.input or not args.output:
            print('ERROR: file mode requires --input and --output', flush=True)
            sys.exit(1)
        run_files(args, model, device, use_half)


if __name__ == '__main__':
    main()
