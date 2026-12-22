// What a mur built from murmur main prints, recorded for the tests that check the SDK against it.
// Imported by test files only; nothing in index.ts exports it, and package.json's `files` leaves
// `*.testsupport.*` out of the published package.
//
// Recorded 2026-12-22 with mur 0.18.0-dev, commit 95e48e08e53a7cb3f61ce628e256a45c27441d26
// (the `mur` on $PATH, run from /tmp/scope-fixture-f03d681f):
//
//     mur version --json
//     mur run --explain-scope --json --manifest=/tmp/scope-fixture-f03d681f/murmur.yaml
//     mur run --explain-scope --json --manifest=/tmp/scope-fixture-f03d681f/no-inference/murmur.yaml
//
// The manifest behind MUR_MAIN_EXPLAIN_SCOPE, /tmp/scope-fixture-f03d681f/murmur.yaml:
//
//     name: scope-fixture
//     version: "0.1.0"
//
//     inference:
//       driver:
//         artifact: murmur/driver-openai
//       model: gpt-5
//       effort: high
//       thinking: enabled
//       compaction:
//         model: gpt-5-mini
//         effort: low
//
//     artifacts:
//       - name: murmur/driver-openai
//         runtime: driver
//         version: "0.19.0"
//         gateway:
//           endpoint: https://api.openai.com/v1
//           api_key: ${OPENAI_API_KEY}
//       - name: murmur/tool-report
//         runtime: tool
//         version: "0.7.0"
//         capabilities:
//           state: {}
//
//     capabilities:
//       shell:
//         allow: ["git"]
//
// The manifest behind MUR_MAIN_EXPLAIN_SCOPE_NO_INFERENCE, /tmp/scope-fixture-f03d681f/no-inference/murmur.yaml:
// the same file without the `inference:` block and without the murmur/driver-openai entry.
//
//     name: scope-fixture
//     version: "0.1.0"
//
//     artifacts:
//       - name: murmur/tool-report
//         runtime: tool
//         version: "0.7.0"
//         capabilities:
//           state: {}
//
//     capabilities:
//       shell:
//         allow: ["git"]
//
// The documents below are mur's output, verbatim. A test that needs a variant copies one with
// structuredClone and changes the copy.

/** The `commands` map of `mur version --json` from mur 0.18.0-dev, commit 95e48e08e53a7cb3f61ce628e256a45c27441d26, recorded 2026-12-22. */
export const MUR_MAIN_COMMANDS: Readonly<Record<string, number>> = {
  "auth configure --json": 1,
  "auth import": 1,
  "auth status --json": 1,
  "control show --json": 1,
  "conversation ls --json": 1,
  "conversation show --json": 1,
  "deploy run --json": 1,
  "doctor --json": 1,
  "eval diff --run --json": 1,
  "eval show --json": 1,
  "install --json": 1,
  "list --json": 1,
  "precompile --json": 1,
  "ps --json": 1,
  "run --explain-scope --json": 4,
  "run --json": 1,
  "run --output": 1,
  "run --roster --json": 1,
  "token": 1,
  "trace attach --json": 1,
  "trace export --json": 1,
  "trace list --json": 1,
  "trace rm --json": 1,
  "trace verify --json": 1,
  "version --json": 1
};

/** `mur run --explain-scope --json --manifest=…` from the same mur, for /tmp/scope-fixture-f03d681f/murmur.yaml, verbatim. */
export const MUR_MAIN_EXPLAIN_SCOPE: Readonly<Record<string, unknown>> = {
  "declared_containment": "advisory",
  "achieved_containment": "scoped",
  "host_containment": "sealed",
  "floor_met": true,
  "enforcement_tier": "landlock+seccomp",
  "routes": [
    {
      "route": "shell",
      "present": true,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": []
    },
    {
      "route": "plan-shell-steps",
      "present": false,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": []
    },
    {
      "route": "wasm-tools",
      "present": true,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": [
        "murmur/tool-report"
      ]
    },
    {
      "route": "drivers",
      "present": true,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": [
        "murmur/driver-openai"
      ]
    },
    {
      "route": "hooks",
      "present": false,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": []
    },
    {
      "route": "process-harness",
      "present": false,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": []
    },
    {
      "route": "harness-tools",
      "present": false,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": []
    }
  ],
  "userns_grant": "restriction_disabled_host_wide",
  "landlock_abi": 3,
  "filesystem_scope": null,
  "workdir_exec": false,
  "read_only_paths": [],
  "read_only_advisory_for": [],
  "preopens": [
    {
      "artifact": "murmur/driver-openai",
      "role": "driver",
      "scope": null,
      "surface": "whole-workdir",
      "runtime_dir_reach": null,
      "extra_roots": []
    },
    {
      "artifact": "murmur/tool-report",
      "role": "tool",
      "scope": null,
      "surface": "whole-workdir",
      "runtime_dir_reach": "murmur-runtime",
      "extra_roots": []
    }
  ],
  "network_allow": [],
  "unix_sockets": false,
  "shell_allow": [
    "git"
  ],
  "spawn_allow": [],
  "spawn_workdir_snapshot": [],
  "spawn_dispatch": false,
  "parent_workdir": null,
  "images": {
    "keep": 5,
    "max_bytes": 5242880,
    "max_per_turn": 5,
    "keep_applies": true
  },
  "inference": {
    "model": "gpt-5",
    "effort": "high",
    "thinking": "enabled",
    "from_roster": []
  },
  "resources": {
    "memory_bytes": {
      "value": 34359738368,
      "declared": false
    },
    "workdir_max_bytes": {
      "value": 10737418240,
      "declared": false
    },
    "max_open_files": {
      "value": 1024,
      "declared": false
    },
    "max_file_size_bytes": {
      "value": 4294967296,
      "declared": false
    },
    "max_processes": {
      "value": 128,
      "declared": false
    },
    "cpu_seconds": {
      "value": null,
      "declared": false
    },
    "cgroup_memory_bytes": {
      "value": 4294967296,
      "declared": false
    },
    "cgroup_pids_max": {
      "value": 256,
      "declared": false
    },
    "cgroup_cpu_percent": {
      "value": null,
      "declared": false
    },
    "cgroup_io_bytes_per_sec": {
      "value": 104857600,
      "declared": false
    }
  },
  "shell_env": {
    "baseline": [
      "CARGO_HOME",
      "LANG",
      "LC_ALL",
      "LOGNAME",
      "PATH",
      "RUSTUP_HOME",
      "TERM",
      "USER"
    ],
    "always_removed": [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GOOGLE_API_KEY",
      "HUGGING_FACE_HUB_TOKEN",
      "AWS_*",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "DOCKER_*",
      "KUBECONFIG",
      "NPM_TOKEN",
      "PYPI_TOKEN",
      "CARGO_REGISTRY_TOKEN",
      "*_API_KEY"
    ],
    "strip_env": [],
    "session_set": [
      "HOME",
      "MURMUR_RECORDS_DIR",
      "MURMUR_RUNTIME_DIR",
      "TEMP",
      "TMP",
      "TMPDIR",
      "USERPROFILE"
    ]
  },
  "env_allow": [],
  "plan_submit": false,
  "install_skill": [],
  "install_tool": [],
  "install_from": [],
  "interpreter_runtime_grants": [],
  "derived_interpreter_runtime": [],
  "trust_store": [],
  "declared_needs": [],
  "pinned_programs": [],
  "name_resolution": [
    "/etc/hosts",
    "/etc/nsswitch.conf"
  ],
  "host_paths": [],
  "lead_folder": null,
  "exports_files": null,
  "peer_files": null,
  "peer_tasks": false,
  "peer_fetch_allow": [],
  "state_stores": [
    {
      "artifact": "murmur/tool-report",
      "store": "scope-fixture",
      "host_path": "/home/agape/.murmur/state/scope-fixture"
    }
  ],
  "configured_artifacts": [],
  "staged_runtime_grants": [],
  "runtime_writes": [
    {
      "path": "peer-in",
      "kind": "directory",
      "condition": "peer-fetch"
    },
    {
      "path": "out",
      "kind": "directory",
      "condition": "script-session"
    }
  ],
  "manifest_files": [],
  "gateway_credentials": [
    {
      "artifact": "murmur/driver-openai",
      "credential": "OPENAI_API_KEY",
      "required": true,
      "source": "config"
    }
  ],
  "io_max": {
    "declared_bytes_per_sec": 104857600,
    "status": "enforced"
  },
  "cgroup_scope": {
    "status": "delegated"
  },
  "filesystem_boundary": {
    "restriction": "enforced",
    "not_protected": [
      "A path outside the granted set is denied rather than absent: Landlock refuses the open, and stat, access and readlink on that path still succeed and still report the real file's metadata, because Landlock mediates the operations that touch a file and not path resolution. A probe that only asks whether a path exists therefore learns nothing about what was denied — read the file to see the refusal. Declaring capabilities.containment: sealed on a host that reaches the sealed tier composes a root the path is not in at all.",
      "Path rewriting is a convenience, not a boundary: HOME is set to the session's home folder, home/ in its records directory, on every tier, so `cat ~/.ssh/id_rsa` answers \"No such file or directory\" whether or not anything was denied — the tilde resolved into that folder and the host file was never looked for. A ~-based probe is therefore never evidence of containment; test with an absolute path to a real file outside the workdir instead."
    ]
  },
  "runtime_dir": {
    "path": "/home/agape/.murmur/sessions/<session-id>/runtime",
    "read_only_to_commands": true,
    "enforced_by": "landlock",
    "not_protected_because": null
  },
  "records_dir": {
    "path": "/home/agape/.murmur/records/tmp/scope-fixture-f03d681f/workdir/<session-id>",
    "read_only_to_commands": true,
    "enforced_by": "landlock",
    "not_protected_because": null
  },
  "temp_dir": {
    "path": "/home/agape/.murmur/records/tmp/scope-fixture-f03d681f/workdir/<session-id>/tmp",
    "tmpdir": "/tmp",
    "tmp_mapped": true,
    "mapped_by": "mount-namespace",
    "not_mapped_because": null
  },
  "process_view": {
    "private": true,
    "mounted_by": "pid-namespace",
    "not_private_because": null
  },
  "unconfined": null,
  "harness": null
};

/** `mur run --explain-scope --json --manifest=…` from the same mur, for /tmp/scope-fixture-f03d681f/no-inference/murmur.yaml, verbatim. */
export const MUR_MAIN_EXPLAIN_SCOPE_NO_INFERENCE: Readonly<Record<string, unknown>> = {
  "declared_containment": "advisory",
  "achieved_containment": "scoped",
  "host_containment": "sealed",
  "floor_met": true,
  "enforcement_tier": "landlock+seccomp",
  "routes": [
    {
      "route": "shell",
      "present": true,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": []
    },
    {
      "route": "plan-shell-steps",
      "present": false,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": []
    },
    {
      "route": "wasm-tools",
      "present": true,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": [
        "murmur/tool-report"
      ]
    },
    {
      "route": "drivers",
      "present": false,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": []
    },
    {
      "route": "hooks",
      "present": false,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": []
    },
    {
      "route": "process-harness",
      "present": false,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": []
    },
    {
      "route": "harness-tools",
      "present": false,
      "under_class": true,
      "mechanism": "landlock+seccomp",
      "note": null,
      "artifacts": []
    }
  ],
  "userns_grant": "restriction_disabled_host_wide",
  "landlock_abi": 3,
  "filesystem_scope": null,
  "workdir_exec": false,
  "read_only_paths": [],
  "read_only_advisory_for": [],
  "preopens": [
    {
      "artifact": "murmur/tool-report",
      "role": "tool",
      "scope": null,
      "surface": "whole-workdir",
      "runtime_dir_reach": "murmur-runtime",
      "extra_roots": []
    }
  ],
  "network_allow": [],
  "unix_sockets": false,
  "shell_allow": [
    "git"
  ],
  "spawn_allow": [],
  "spawn_workdir_snapshot": [],
  "spawn_dispatch": false,
  "parent_workdir": null,
  "images": {
    "keep": 5,
    "max_bytes": 5242880,
    "max_per_turn": 5,
    "keep_applies": true
  },
  "inference": null,
  "resources": {
    "memory_bytes": {
      "value": 34359738368,
      "declared": false
    },
    "workdir_max_bytes": {
      "value": 10737418240,
      "declared": false
    },
    "max_open_files": {
      "value": 1024,
      "declared": false
    },
    "max_file_size_bytes": {
      "value": 4294967296,
      "declared": false
    },
    "max_processes": {
      "value": 128,
      "declared": false
    },
    "cpu_seconds": {
      "value": null,
      "declared": false
    },
    "cgroup_memory_bytes": {
      "value": 4294967296,
      "declared": false
    },
    "cgroup_pids_max": {
      "value": 256,
      "declared": false
    },
    "cgroup_cpu_percent": {
      "value": null,
      "declared": false
    },
    "cgroup_io_bytes_per_sec": {
      "value": 104857600,
      "declared": false
    }
  },
  "shell_env": {
    "baseline": [
      "CARGO_HOME",
      "LANG",
      "LC_ALL",
      "LOGNAME",
      "PATH",
      "RUSTUP_HOME",
      "TERM",
      "USER"
    ],
    "always_removed": [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GOOGLE_API_KEY",
      "HUGGING_FACE_HUB_TOKEN",
      "AWS_*",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "DOCKER_*",
      "KUBECONFIG",
      "NPM_TOKEN",
      "PYPI_TOKEN",
      "CARGO_REGISTRY_TOKEN",
      "*_API_KEY"
    ],
    "strip_env": [],
    "session_set": [
      "HOME",
      "MURMUR_RECORDS_DIR",
      "MURMUR_RUNTIME_DIR",
      "TEMP",
      "TMP",
      "TMPDIR",
      "USERPROFILE"
    ]
  },
  "env_allow": [],
  "plan_submit": false,
  "install_skill": [],
  "install_tool": [],
  "install_from": [],
  "interpreter_runtime_grants": [],
  "derived_interpreter_runtime": [],
  "trust_store": [],
  "declared_needs": [],
  "pinned_programs": [],
  "name_resolution": [
    "/etc/hosts",
    "/etc/nsswitch.conf"
  ],
  "host_paths": [],
  "lead_folder": null,
  "exports_files": null,
  "peer_files": null,
  "peer_tasks": false,
  "peer_fetch_allow": [],
  "state_stores": [
    {
      "artifact": "murmur/tool-report",
      "store": "scope-fixture",
      "host_path": "/home/agape/.murmur/state/scope-fixture"
    }
  ],
  "configured_artifacts": [],
  "staged_runtime_grants": [],
  "runtime_writes": [
    {
      "path": "peer-in",
      "kind": "directory",
      "condition": "peer-fetch"
    },
    {
      "path": "out",
      "kind": "directory",
      "condition": "script-session"
    }
  ],
  "manifest_files": [],
  "gateway_credentials": [],
  "io_max": {
    "declared_bytes_per_sec": 104857600,
    "status": "enforced"
  },
  "cgroup_scope": {
    "status": "delegated"
  },
  "filesystem_boundary": {
    "restriction": "enforced",
    "not_protected": [
      "A path outside the granted set is denied rather than absent: Landlock refuses the open, and stat, access and readlink on that path still succeed and still report the real file's metadata, because Landlock mediates the operations that touch a file and not path resolution. A probe that only asks whether a path exists therefore learns nothing about what was denied — read the file to see the refusal. Declaring capabilities.containment: sealed on a host that reaches the sealed tier composes a root the path is not in at all.",
      "Path rewriting is a convenience, not a boundary: HOME is set to the session's home folder, home/ in its records directory, on every tier, so `cat ~/.ssh/id_rsa` answers \"No such file or directory\" whether or not anything was denied — the tilde resolved into that folder and the host file was never looked for. A ~-based probe is therefore never evidence of containment; test with an absolute path to a real file outside the workdir instead."
    ]
  },
  "runtime_dir": {
    "path": "/home/agape/.murmur/sessions/<session-id>/runtime",
    "read_only_to_commands": true,
    "enforced_by": "landlock",
    "not_protected_because": null
  },
  "records_dir": {
    "path": "/home/agape/.murmur/records/tmp/scope-fixture-f03d681f/no-inference/workdir/<session-id>",
    "read_only_to_commands": true,
    "enforced_by": "landlock",
    "not_protected_because": null
  },
  "temp_dir": {
    "path": "/home/agape/.murmur/records/tmp/scope-fixture-f03d681f/no-inference/workdir/<session-id>/tmp",
    "tmpdir": "/tmp",
    "tmp_mapped": true,
    "mapped_by": "mount-namespace",
    "not_mapped_because": null
  },
  "process_view": {
    "private": true,
    "mounted_by": "pid-namespace",
    "not_private_because": null
  },
  "unconfined": null,
  "harness": null
};
