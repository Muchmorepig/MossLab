"""MossLab marker dot plot. Usage: python plot_marker.py input.tsv output.pdf"""
import argparse
import csv
import json
import math
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.colors import LinearSegmentedColormap


def plot(source, destination, color):
    with source.open(encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle, delimiter="\t")
        required = {"gene", "cell_type", "fraction", "mean_expression"}
        if not required.issubset(reader.fieldnames or []):
            raise ValueError("缺少列：" + ", ".join(sorted(required - set(reader.fieldnames or []))))
        points = {}
        for row in reader:
            key = (row["gene"].strip(), row["cell_type"].strip())
            fraction, mean = float(row["fraction"]), float(row["mean_expression"])
            if not all(key) or key in points or not (0 <= fraction <= 1 and math.isfinite(mean)):
                raise ValueError(f"第 {reader.line_num} 行存在空标签、重复组合或无效数值；fraction 应在 0–1。")
            points[key] = (fraction, mean)
    if not points:
        raise ValueError("数据表为空")
    genes = list(dict.fromkeys(key[0] for key in points))
    cells = list(dict.fromkeys(key[1] for key in points))
    fig, ax = plt.subplots(figsize=(max(6, len(cells)*0.8+3), max(3.5, len(genes)*0.38+2)),
                           layout="constrained")
    fractions, means = zip(*points.values())
    cmap = LinearSegmentedColormap.from_list("expression", ["#dce4dd", color])
    dots = ax.scatter([cells.index(c) for g, c in points], [genes.index(g) for g, c in points],
                      s=[200*f for f in fractions], c=means, cmap=cmap)
    ax.set_xticks(range(len(cells)), cells, rotation=35, ha="right")
    ax.set_yticks(range(len(genes)), genes)
    ax.set_xlim(-0.6, len(cells)-0.4)
    ax.set_ylim(len(genes)-0.4, -0.6)
    fig.colorbar(dots, ax=ax, label="Mean expression")
    handles = [ax.scatter([], [], s=200*f, color="#59685e", label=f"{f:.0%}") for f in (0.25, 0.5, 1)]
    fig.legend(handles=handles, loc="outside upper center", ncols=3, title="Expressing cells")
    fig.savefig(destination, dpi=180)
    plt.close(fig)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    config = json.loads(Path(__file__).with_name("template.json").read_text(encoding="utf-8"))
    plot(args.input, args.output, config["color"])
