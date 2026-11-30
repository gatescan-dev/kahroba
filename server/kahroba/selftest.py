"""Built-in self-test of the toolchain inside WSL (run by the desktop app at every start).

Each check returns {id, group, label, level: ok | warn | fail, detail, ms}. 'fail' blocks the flow that needs the
tool; 'warn' is shown but does not block. The deep checks run each tool once on a tiny input, so a tool that is
installed but broken (missing library, Qt platform, PDK path) is found before the user starts a real job."""
from __future__ import annotations

import os
import shutil
import subprocess
import time
from pathlib import Path

from .config import CIEL, KDIR, ORFS, PROJECTS, SERVER_ROOT, VERSION, tool_env, which

WORK = KDIR / "selftest"


def _run(cmd, timeout=60, cwd=None, shell=False):
    env = dict(tool_env())
    env["QT_QPA_PLATFORM"] = "offscreen"
    p = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout, shell=shell,
                       executable="/bin/bash" if shell else None)
    return p.returncode, (p.stdout or "") + (p.stderr or "")


def _first(txt: str) -> str:
    for line in txt.splitlines():
        line = line.strip()
        if line:
            return line[:140]
    return ""


def _check(out: list, cid: str, group: str, label: str, fn):
    t0 = time.time()
    try:
        level, detail = fn()
    except subprocess.TimeoutExpired:
        level, detail = "fail", "timed out"
    except Exception as e:  # noqa: BLE001
        level, detail = "fail", f"{type(e).__name__}: {e}"[:200]
    out.append(dict(id=cid, group=group, label=label, level=level, detail=detail, ms=int((time.time() - t0) * 1000)))


def _version(cmd):
    def f():
        if not which(cmd[0]):
            return "fail", f"{cmd[0]} not found on the tool PATH"
        rc, txt = _run(cmd, timeout=40)
        return ("ok" if rc == 0 or _first(txt) else "fail"), _first(txt) or f"exit {rc}"
    return f


def checks(deep: bool = True) -> list[dict]:
    out: list[dict] = []
    WORK.mkdir(parents=True, exist_ok=True)

    # ---------------------------------------------------------------- environment
    def env_ll():
        f = KDIR / "ll.env"
        if not f.exists():
            return "fail", "~/.kahroba/ll.env missing (toolchain not provisioned)"
        if not Path("/nix/store").is_dir():
            return "fail", "/nix/store missing"
        return "ok", f"backend {VERSION}, tool environment loaded"
    _check(out, "env", "System", "Tool environment", env_ll)

    def disk():
        st = shutil.disk_usage(str(Path.home()))
        free = st.free / 2**30
        PROJECTS.mkdir(parents=True, exist_ok=True)
        probe = PROJECTS / ".write_probe"
        probe.write_text("ok")
        probe.unlink()
        return ("ok" if free > 3 else "warn" if free > 0.5 else "fail"), f"{free:.1f} GB free, projects folder writable"
    _check(out, "disk", "System", "Disk space and project folder", disk)

    def surfer():
        idx = KDIR / "app" / "surfer-web" / "index.html"
        return ("ok", "waveform viewer files present") if idx.exists() else ("warn", "Surfer web build missing (external Surfer still works)")
    _check(out, "surfer", "System", "Surfer waveform viewer", surfer)

    # ---------------------------------------------------------------- tools present
    for cid, label, cmd in [
        ("yosys", "Yosys", ["yosys", "-V"]),
        ("openroad", "OpenROAD", ["openroad", "-version"]),
        ("sta", "OpenSTA", ["sta", "-version"]),
        ("librelane", "LibreLane", ["librelane", "--version"]),
        ("magic", "Magic", ["magic", "--version"]),
        ("klayout", "KLayout", ["klayout", "-v"]),
        ("verilator", "Verilator", ["verilator", "--version"]),
        ("iverilog", "Icarus Verilog", ["iverilog", "-V"]),
        ("ghdl", "GHDL", ["ghdl", "--version"]),
        ("ciel", "ciel (PDK manager)", ["ciel", "--version"]),
    ]:
        _check(out, cid, "Tools", label, _version(cmd))

    def netgen():
        if not which("netgen"):
            return "fail", "netgen not found"
        rc, txt = _run(["netgen", "-batch", "quit"], timeout=40)
        return "ok", _first(txt) or "netgen runs"
    _check(out, "netgen", "Tools", "Netgen", netgen)

    def cocotb():
        rc, txt = _run([str(KDIR / "venv" / "bin" / "python"), "-c", "import cocotb, cocotb_tools; print(cocotb.__version__)"], timeout=40)
        return ("ok" if rc == 0 else "fail"), ("cocotb " + _first(txt)) if rc == 0 else _first(txt)
    _check(out, "cocotb", "Tools", "cocotb (Python testbenches)", cocotb)

    def ghdl_plugin():
        rc, txt = _run(["yosys", "-q", "-m", "ghdl", "-p", "help ghdl"], timeout=40)
        return ("ok", "VHDL synthesis plugin loads") if rc == 0 else ("warn", _first(txt))
    _check(out, "yosys-ghdl", "Tools", "Yosys GHDL plugin", ghdl_plugin)

    # ---------------------------------------------------------------- PDKs
    def sky130():
        d = CIEL / "sky130A" / "libs.ref" / "sky130_fd_sc_hd"
        return ("ok", "sky130A installed") if d.is_dir() else ("fail", "sky130A not installed (PDK manager)")
    _check(out, "pdk-sky130", "PDKs", "SkyWater 130 nm", sky130)

    def orfs():
        p = ORFS / "flow" / "platforms"
        have = [x for x in ("nangate45", "asap7") if (p / x).is_dir()]
        if len(have) == 2:
            return "ok", "nangate45 and asap7 installed"
        return "warn", f"installed: {', '.join(have) or 'none'} (download from the PDK manager)"
    _check(out, "pdk-orfs", "PDKs", "Predictive 45 nm / 7 nm", orfs)

    if not deep:
        return out

    # ---------------------------------------------------------------- functional tests on tiny inputs
    v = WORK / "t.v"
    v.write_text("module t(input clk, input [3:0] a, output reg [3:0] q); always @(posedge clk) q <= q + a; endmodule\n")

    def f_yosys():
        rc, txt = _run(["yosys", "-q", "-p", f"read_verilog {v}; synth -top t; stat"], timeout=90)
        return ("ok", "synthesised a 4-bit accumulator") if rc == 0 else ("fail", _first(txt))
    _check(out, "run-yosys", "Function", "Synthesis run (Yosys)", f_yosys)

    def f_iverilog():
        tb = WORK / "tb.v"
        tb.write_text("module tb; reg clk=0; reg [3:0] a=1; wire [3:0] q; t u(clk,a,q); initial begin u.q=0; "
                      "repeat(6) #1 clk=~clk; if (q==3) $display(\"PASS\"); else $display(\"FAIL %d\", q); $finish; end endmodule\n")
        rc, txt = _run(f"iverilog -o {WORK}/sim.out {v} {tb} && vvp -n {WORK}/sim.out", timeout=60, shell=True)
        return ("ok", "simulation PASS") if "PASS" in txt else ("fail", _first(txt) or f"exit {rc}")
    _check(out, "run-iverilog", "Function", "Simulation run (Icarus)", f_iverilog)

    def f_verilator():
        rc, txt = _run(["verilator", "--lint-only", "-Wno-fatal", str(v)], timeout=60)
        return ("ok", "lint clean") if rc == 0 else ("fail", _first(txt))
    _check(out, "run-verilator", "Function", "Lint run (Verilator)", f_verilator)

    def f_openroad():
        tcl = WORK / "or.tcl"
        tcl.write_text("puts kahroba-ok\nexit\n")
        rc, txt = _run(["openroad", "-no_init", "-exit", str(tcl)], timeout=90)
        return ("ok", "OpenROAD starts") if "kahroba-ok" in txt else ("fail", _first(txt) or f"exit {rc}")
    _check(out, "run-openroad", "Function", "OpenROAD start", f_openroad)

    def f_layout():
        gds = WORK / "box.gds"
        png = WORK / "box.png"
        for f in (gds, png):
            if f.exists():
                f.unlink()
        mk = WORK / "mk.py"
        mk.write_text("import pya\nly=pya.Layout(); ly.dbu=0.001; c=ly.create_cell('TOP'); l=ly.layer(68,20)\n"
                      "c.shapes(l).insert(pya.Box(0,0,10000,5000)); ly.write(out)\n")
        rc, txt = _run(["klayout", "-zz", "-r", str(mk), "-rd", f"out={gds}"], timeout=90)
        if not gds.exists():
            return "fail", "KLayout could not write a GDS: " + _first(txt)
        rc, txt = _run(["klayout", "-zz", "-r", str(SERVER_ROOT / "klayout_render.py"), "-rd", f"gds={gds}",
                        "-rd", "lyp=", "-rd", f"out={png}", "-rd", "size=256"], timeout=120)
        if png.exists() and png.stat().st_size > 0:
            return "ok", "GDS written and rendered to an image"
        return "fail", "layout rendering failed: " + _first(txt)
    _check(out, "run-layout", "Function", "Layout view (KLayout render)", f_layout)
    return out


def summary(items: list[dict]) -> dict:
    lv = [i["level"] for i in items]
    return {"ok": lv.count("ok"), "warn": lv.count("warn"), "fail": lv.count("fail"),
            "pid": os.getpid(), "version": VERSION}
