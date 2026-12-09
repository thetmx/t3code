# Virtual machines on Google Cloud

`t3 vm` creates Google Cloud machines that run your own NixOS flake, so agents get a disposable
machine with the tools you choose. It needs `gcloud` signed in to the project, and `nix` on the
machine you run it from.

```bash
t3 vm create agent            # create a machine from the "agent" profile
t3 vm list                    # machines t3 vm created, with their live status
t3 vm delete agent-3f9a1c     # delete the machine and its disk
```

## Profiles

Profiles live in `virtual-machine.json` in T3 Code's data folder (`~/.t3/userdata` by default):

```json
{
  "profiles": {
    "agent": {
      "flake": "github:you/infra#agent",
      "gcp": { "project": "my-project", "zone": "us-central1-a" },
      "machine": { "type": "e2-standard-4", "diskSizeGb": 100 },
      "files": [
        {
          "destination": "/var/lib/t3-vm/secrets/tailscale-up-flags",
          "localPath": "~/.config/t3-vm/tailscale-up-flags"
        },
        {
          "destination": "/var/lib/t3-vm/secrets/github-token",
          "gcpSecret": "t3-vm-github-token",
          "mode": "0400",
          "owner": "1000:100"
        },
        { "destination": "/etc/gitconfig", "localPath": "~/.gitconfig", "mode": "0644" }
      ]
    }
  }
}
```

- `flake` names a `nixosConfiguration` that includes a [disko](https://github.com/nix-community/disko)
  disk layout. [`infra/virtual-machine`](../../infra/virtual-machine) is a working example that joins
  Tailscale and clones repositories from GitHub at boot. If your configuration imports nixpkgs'
  `google-compute-config.nix`, turn off `security.googleOsLogin` as the example does unless your
  project uses OS Login: its PAM check otherwise refuses every SSH key.
- `gcp.serviceAccount` attaches a service account to the machine, for example one your tailnet
  trusts through workload identity federation.
- `gcp.network` and `gcp.subnet` are optional. Machines get no public address: `t3 vm` reaches them
  through IAP, so the network needs a firewall rule allowing SSH from `35.235.240.0/20` and Cloud NAT
  for downloads.
- `machine.imageProject` and `machine.imageFamily` choose the Debian image installed over (default
  `debian-cloud`/`debian-12`). The machine needs at least 2 GB of memory for the installer.
- `files` are copied onto the machine before its first boot. A `gcpSecret` is read from Secret
  Manager in the profile's project; a `localPath` is copied from this computer. Files default to mode
  `0600`, owned by root unless `owner` gives a numeric `uid:gid`.

Keep secrets out of the flake: anything in it ends up in the machine's world-readable Nix store.

## Reaching a machine

Machines ignore project-wide SSH keys, so only keys added to the machine itself can log in. Once
created, open a shell with:

```bash
gcloud compute ssh <name> --project=<project> --zone=<zone> --tunnel-through-iap
```

If `create` fails, the machine stays listed as `failed` so you can look at it, and it keeps running
until you delete it.

## Connecting T3 Code

The example flake runs a T3 server as the `agent` user, reachable only over Tailscale on port 3773.
It joins your tailnet under its instance name with the `tailscale up` flags in
`tailscale-up-flags`, one per line: either `--auth-key=...`, or `--client-id=...`,
`--audience=...` and `--advertise-tags=...` when `gcp.serviceAccount` is trusted through workload
identity federation, which needs no key.

To pair it, open a shell on the machine and run `sudo -iu agent npx t3@0.1.5 pair`, then add the
environment in the app with the machine's tailnet name. Run `sudo tailscale logout` before deleting
the machine so it leaves your tailnet.
