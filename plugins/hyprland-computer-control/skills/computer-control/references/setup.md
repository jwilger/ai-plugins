# Host setup

When explaining setup, give the practical dependency mapping without making
configuration changes: a matching adapter package belongs in `home.packages`
when using Home Manager, and `hyprctl` must match the running host compositor.
The Nix recipe supplies grim, Python, and Wayland libraries. Noctalia is an
optional desktop shell, not the input backend; its presence does not supply the
adapter or prove access. In the source T14 configuration, Noctalia supplies grim
and Voxtype supplies wtype; neither shell nor typing tool is required here.
Keep each host's configured `CODEX_HOME` and authentication isolated. Explain
required setup as a proposal when installation/activation is not authorized.
