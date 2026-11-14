"""Master Blender 5.3 build entrypoint to regenerate all Grossie HQ 3D assets and textures."""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
BLENDER_DIR = SCRIPT_DIR.parent
ROOT_DIR = BLENDER_DIR.parent
sys.path.insert(0, str(SCRIPT_DIR))

from generate_character_base import generate_character_asset  # noqa: E402
from generate_textures import generate_all_textures  # noqa: E402
from generate_workstation import generate_workstation_asset  # noqa: E402


def sync_public_textures() -> None:
    src_dir = BLENDER_DIR / "textures"
    dst_dir = ROOT_DIR / "public" / "assets" / "textures"
    dst_dir.mkdir(parents=True, exist_ok=True)
    generate_all_textures(src_dir)
    for png in src_dir.glob("*.png"):
        shutil.copy2(png, dst_dir / png.name)


def main() -> None:
    sync_public_textures()
    generate_character_asset()
    generate_workstation_asset()

    env_script = SCRIPT_DIR / "generate_hq_environment.py"
    if env_script.exists():
        from generate_hq_environment import generate_hq_environment_asset

        generate_hq_environment_asset()


if __name__ == "__main__":
    main()
