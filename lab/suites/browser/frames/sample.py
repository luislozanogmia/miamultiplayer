"""Sample only the synthetic fixture on two dedicated X11 screens."""
import ctypes as c
import json
import os
import signal
import sys
import time

x = c.CDLL("libX11.so.6")
ptr = c.c_void_p
ulong = c.c_ulong


def bind(name, result, *args):
    f = getattr(x, name)
    f.argtypes = args
    f.restype = result
    return f


connect = bind("XOpenDisplay", ptr, c.c_char_p)
root = bind("XDefaultRootWindow", ulong, ptr)
read = bind("XGetImage", ptr, ptr, ulong, c.c_int, c.c_int, c.c_uint, c.c_uint, ulong, c.c_int)
release = bind("XDestroyImage", c.c_int, ptr)
width = bind("XDisplayWidth", c.c_int, ptr, c.c_int)
height = bind("XDisplayHeight", c.c_int, ptr, c.c_int)


class Image(c.Structure):
    _fields_ = [(k, c.c_int) for k in ("width", "height", "offset", "format")] + [
        ("data", ptr), ("order", c.c_int), ("unit", c.c_int), ("bit_order", c.c_int),
        ("pad", c.c_int), ("depth", c.c_int), ("stride", c.c_int), ("bpp", c.c_int)]


def capture(d, left, top, w, h):
    buf = read(d, root(d), left, top, w, h, 0xffffffff, 2)
    if not buf:
        raise RuntimeError("Screen read failed")
    try:
        im = Image.from_address(buf)
        if im.bpp != 32 or im.stride != w*4 or im.order != 0:
            raise RuntimeError("Expected little-endian XRGB")
        return c.string_at(im.data, w*h*4)
    finally:
        release(buf)


def screen(display):
    d = connect(display.encode())
    if not d:
        raise RuntimeError("Cannot read the isolated X display")
    w, h = width(d, 0), height(d, 0)
    raw = capture(d, 0, 0, w, h)
    marker = bytes.fromhex("9bd511")*24 + bytes.fromhex("452fd7")*24
    rgb = bytearray(w*h*3)
    for i in range(3):
        rgb[i::3] = raw[i::4]
    pos = rgb.find(marker)
    if pos < 0 or pos % 3:
        raise RuntimeError("Open the frame fixture with a 1:1 scale in the expanded browser panel")
    left, top = pos//3 % w, pos//3//w
    if left+630 > w or top+600 > h:
        raise RuntimeError("Fixture clipped")
    return d, left, top, []


kind, mode = sys.argv[1:]
screens = [screen(os.environ["DISPLAY"])]
if mode == "viewer":
    os.environ["XAUTHORITY"] = os.environ["MIA_SOURCE_AUTH"]
    screens.insert(0, screen(os.environ["MIA_SOURCE_DISPLAY"]))

# The left edge encodes a frame number. Compare the adjacent content too.
rect = {"typing": (10, 24, 610, 20), "page": (330, 100, 275, 40),
        "burst": (330, 100, 275, 40), "list": (10, 100, 275, 40),
        "animation": (10, 468, 600, 84)}[kind]
running = True


def stop(*args):
    global running
    running = False


signal.signal(signal.SIGTERM, stop)
print(json.dumps([s[1:3] for s in screens]), flush=True)
deadline = time.monotonic()+15
dx, dy, w, h = rect
while running and time.monotonic() < deadline:
    for d, left, top, frames in screens:
        data = capture(d, left+dx, top+dy, w, h)
        now = time.time_ns()/1e6
        if kind == "typing":
            line = data[10*w*4:11*w*4:4]
            value = (len(line.rstrip(b"\xff"))+9)//10
        else:
            value = data[2] if data[:2] == bytes([53, 157]) else -1
        if not frames or frames[-1][0] != value:
            frames.append((value, now, data))
    time.sleep(.0016)
# Keep only comparisons, never images or hashes.
reference = {v: checksum for v, _, checksum in screens[0][3]}
print(json.dumps([[(v, t, reference.get(v) == checksum) for v, t, checksum in s[3]] for s in screens]))
