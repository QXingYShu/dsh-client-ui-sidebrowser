"""Longest run of consecutive uniform full-width rows in a frame, as a share of its height.

A page being scrolled cannot produce one: scrolled content carries detail. A region
nobody painted can. This is the criterion the user's own screenshots were measured
with, re-expressed over Pillow so the measurement does not need a browser tab that
may be throttled (a hidden background tab's canvas decode is exactly that).

Self-tests first, then measures whatever it is pointed at.
"""
import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw


def measure(path, tolerance=2, sample_columns=60):
    image = Image.open(path).convert('RGB')
    width, height = image.size
    pixels = image.load()
    step_x = max(1, width // sample_columns)

    def row_colour(y):
        first = pixels[4, y]
        for x in range(4, width - 4, step_x):
            p = pixels[x, y]
            if (abs(p[0] - first[0]) > tolerance
                    or abs(p[1] - first[1]) > tolerance
                    or abs(p[2] - first[2]) > tolerance):
                return None
        return first

    best = (0, 0, 0, None)
    run_start, run_len, run_colour = -1, 0, None
    for y in range(height):
        colour = row_colour(y)
        if colour is None:
            run_start, run_len, run_colour = -1, 0, None
            continue
        same = (run_colour is not None
                and abs(colour[0] - run_colour[0]) <= tolerance
                and abs(colour[1] - run_colour[1]) <= tolerance
                and abs(colour[2] - run_colour[2]) <= tolerance)
        if run_start < 0 or not same:
            run_start, run_len, run_colour = y, 1, colour
        else:
            run_len += 1
        if run_len > best[0]:
            best = (run_len, run_start, y, run_colour)

    length, start, end, colour = best
    return {
        'path': str(path),
        'width': width,
        'height': height,
        'run': length,
        'from': start,
        'to': end,
        'pct': round(100.0 * length / height, 1) if height else 0.0,
        'colour': list(colour) if colour is not None else None,
    }


def synthetic(path, band_fraction):
    width, height = 400, 800
    image = Image.new('RGB', (width, height), (248, 248, 248))
    draw = ImageDraw.Draw(image)
    band = int(height * band_fraction)
    for y in range(band, height, 4):
        for x in range(0, width, 4):
            draw.rectangle(
                [x, y, x + 3, y + 3],
                fill=((x * 7 + y * 13) % 256, (x * 11 + y * 3) % 256, (x * 5 + y * 17) % 256),
            )
    image.save(path, quality=90)
    return path


def main():
    scratch = Path('.probe/runtime/banddetect')
    scratch.mkdir(parents=True, exist_ok=True)

    failures = 0
    for fraction in (0.4, 0.15):
        path = synthetic(scratch / f'synthetic-{int(fraction * 100)}.jpg', fraction)
        verdict = measure(path)
        want = round(fraction * 100, 1)
        ok = abs(verdict['pct'] - want) <= 2.0
        failures += 0 if ok else 1
        print(f"self-test {int(fraction * 100)}% band -> measured {verdict['pct']}% "
              f"(colour {verdict['colour']}) {'PASS' if ok else 'FAIL'}")

    clean = scratch / 'synthetic-clean.jpg'
    image = Image.new('RGB', (400, 800))
    draw = ImageDraw.Draw(image)
    for y in range(0, 800, 4):
        for x in range(0, 400, 4):
            draw.rectangle([x, y, x + 3, y + 3],
                           fill=((x * 7 + y * 13) % 256, (x * 11 + y * 3) % 256, (x * 5 + y * 17) % 256))
    image.save(clean, quality=90)
    verdict = measure(clean)
    ok = verdict['pct'] < 2.0
    failures += 0 if ok else 1
    print(f"self-test busy frame -> measured {verdict['pct']}% {'PASS' if ok else 'FAIL'}")

    if failures:
        print(f'REFUSING: {failures} self-test(s) failed')
        return 1

    targets = sorted(Path(p) for p in sys.argv[1:])
    if not targets:
        print('no frames named')
        return 0
    results = []
    for path in targets:
        verdict = measure(path)
        verdict['name'] = path.name
        verdict['bytes'] = path.stat().st_size
        results.append(verdict)
        mark = 'BAND' if verdict['pct'] >= 8 else '    '
        print(f"{mark} {path.name:44s} {verdict['width']}x{verdict['height']} "
              f"run={verdict['run']:3d} {verdict['pct']:5.1f}% rows {verdict['from']}-{verdict['to']} "
              f"colour={verdict['colour']}")
    print(json.dumps({'frames': len(results),
                      'worst': max((r['pct'] for r in results), default=0.0),
                      'banded': sum(1 for r in results if r['pct'] >= 8)}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
