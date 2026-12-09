{
  config,
  lib,
  modulesPath,
  pkgs,
  ...
}:
let
  # Files `t3 vm create` copies in, as named in virtual-machine.json.
  secrets = "/var/lib/t3-vm/secrets";
  # SCSI machine types (e2, n2). NVMe ones (c3, n4) use /dev/nvme0n1 with partitions /dev/nvme0n1p1.
  disk = "/dev/sda";
  repos = [ "Oudwins/t3code" ];
  t3Version = "0.1.5";
  t3Port = 3773;
in
{
  imports = [ "${modulesPath}/virtualisation/google-compute-config.nix" ];

  # Debian GCE images boot UEFI. The kexec installer creates no by-partlabel links on GCE, so
  # partitions are named by path.
  disko.devices.disk.main = {
    type = "disk";
    device = disk;
    content = {
      type = "gpt";
      partitions = {
        ESP = {
          device = "${disk}1";
          size = "512M";
          type = "EF00";
          content = {
            type = "filesystem";
            format = "vfat";
            mountpoint = "/boot";
            mountOptions = [ "umask=0077" ];
          };
        };
        root = {
          device = "${disk}2";
          size = "100%";
          content = {
            type = "filesystem";
            format = "ext4";
            mountpoint = "/";
            extraArgs = [
              "-L"
              "nixos"
            ];
          };
        };
      };
    };
  };
  # google-compute-config assumes its own image layout.
  fileSystems."/".device = lib.mkForce "/dev/disk/by-label/nixos";
  boot.loader.grub = {
    device = lib.mkForce "nodev";
    efiSupport = true;
    efiInstallAsRemovable = true;
  };

  # NixOS does not take the instance name from GCE, so every machine would join the tailnet as
  # "nixos". Set it from the metadata server before tailscaled starts.
  systemd.services.gce-hostname = {
    wantedBy = [ "multi-user.target" ];
    before = [ "tailscaled.service" ];
    wants = [ "network-online.target" ];
    after = [ "network-online.target" ];
    path = [ pkgs.curl ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      name="$(curl -fsS --retry 10 --retry-connrefused -H 'Metadata-Flavor: Google' \
        http://metadata.google.internal/computeMetadata/v1/instance/name)"
      ${pkgs.systemd}/bin/hostnamectl set-hostname --transient "$name"
    '';
  };

  # One `tailscale up` flag per line: `--auth-key=...`, or for workload identity federation with
  # the instance's service account `--client-id=...`, `--audience=...` and `--advertise-tags=...`.
  services.tailscale.enable = true;
  systemd.services.tailscale-up = {
    wantedBy = [ "multi-user.target" ];
    unitConfig.ConditionPathExists = "${secrets}/tailscale-up-flags";
    wants = [
      "network-online.target"
      "tailscaled.service"
    ];
    after = [
      "network-online.target"
      "tailscaled.service"
    ];
    path = [ config.services.tailscale.package ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      mapfile -t flags < ${secrets}/tailscale-up-flags
      tailscale up "''${flags[@]}"
    '';
  };

  # The GCE module enables OS Login, whose PAM check refuses the metadata SSH keys t3 vm and
  # `gcloud compute ssh` use when OS Login is off for the project.
  security.googleOsLogin.enable = lib.mkForce false;

  users.users.agent = {
    isNormalUser = true;
    uid = 1000;
    extraGroups = [ "wheel" ];
  };
  security.sudo.wheelNeedsPassword = false;

  # The agent user's T3 server, at ~agent/.t3. Pair it from another device with
  # `sudo -iu agent npx t3@<version> pair` and its tailnet address.
  systemd.services.t3 = {
    wantedBy = [ "multi-user.target" ];
    wants = [ "network-online.target" ];
    after = [ "network-online.target" ];
    # npm runs package scripts through sh, and the t3 launcher unpacks its release with tar.
    path = with pkgs; [
      bash
      gh
      git
      gnutar
      gzip
      nodejs_24
    ];
    serviceConfig = {
      User = "agent";
      WorkingDirectory = "/home/agent";
      ExecStart = "${pkgs.nodejs_24}/bin/npx --yes t3@${t3Version} serve --host 0.0.0.0 --port ${toString t3Port}";
      Restart = "on-failure";
      RestartSec = 5;
    };
  };
  # The release binary the launcher downloads is linked for generic glibc distributions.
  programs.nix-ld.enable = true;
  # google-compute-config leaves this to VPC rules, which shared networks open wider than the tailnet.
  networking.firewall = {
    enable = lib.mkForce true;
    interfaces.tailscale0.allowedTCPPorts = [ t3Port ];
  };

  environment.systemPackages = with pkgs; [
    gh
    git
    nodejs_24
  ];

  systemd.services.clone-repos = {
    wantedBy = [ "multi-user.target" ];
    unitConfig.ConditionPathExists = "${secrets}/github-token";
    wants = [ "network-online.target" ];
    after = [ "network-online.target" ];
    path = [
      pkgs.gh
      pkgs.git
    ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      User = "agent";
    };
    script = ''
      export GH_TOKEN="$(cat ${secrets}/github-token)"
      mkdir -p ~/code
      for repo in ${lib.escapeShellArgs repos}; do
        [ -d ~/code/"''${repo#*/}" ] || gh repo clone "$repo" ~/code/"''${repo#*/}"
      done
    '';
  };

  nix.settings.experimental-features = [
    "nix-command"
    "flakes"
  ];
  system.stateVersion = "26.05";
}
