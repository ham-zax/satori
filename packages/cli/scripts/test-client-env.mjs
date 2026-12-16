// CLI tests supply a different home per fixture. Ambient OpenCode paths would
// redirect those fixtures to the same real client files across test workers.
delete process.env.XDG_CONFIG_HOME;
delete process.env.OPENCODE_CONFIG;
delete process.env.OPENCODE_CONFIG_DIR;
