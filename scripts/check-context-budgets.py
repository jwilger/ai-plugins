"""Guard eager instruction size. Provider usage remains the end-to-end metric."""
from pathlib import Path

root = Path(__file__).resolve().parents[1] / "plugins"
budgets = {
    "*/skills/*/SKILL.md": 70000,
    "development-system/skills/development-workflow/SKILL.md": 4800,
    "development-system/components/development-discipline/skills/test-driven-development/SKILL.md": 6000,
    "development-system/components/development-discipline/skills/systematic-debugging/SKILL.md": 2000,
    "development-system/agents/*.toml": 6200,
    "development-system/pi/*/SKILL.md": 3000,
    "tiber/skills/*/SKILL.md": 11500,
    "hyprland-computer-control/skills/*/SKILL.md": 3600,
}
failed = False
for pattern, ceiling in budgets.items():
    size = sum(path.stat().st_size for path in root.glob(pattern))
    print(f"{pattern}: {size}/{ceiling} bytes")
    if not 0 < size <= ceiling:
        failed = True
if failed:
    raise SystemExit("Missing or oversized instructions. Check behavior and token usage before changing a budget.")
