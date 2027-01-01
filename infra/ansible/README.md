# Ansible operations

## Inventory and SSH

`inventory.ini` uses a reserved TEST-NET address and placeholder key path. Replace those locally with hosts reached over a private management path; keep private keys outside the repository and retain SSH host-key checking. The server playbook supports Ubuntu 22.04 and 24.04, installs Docker Engine/Compose, kubectl from the selected signed Kubernetes minor repository, and Helm from its signed APT repository. It applies UFW after allowing SSH, disables password/root SSH login, and bounds Docker log growth.

Run from this directory:

```sh
ansible-playbook --syntax-check setup-server.yml
ansible-playbook setup-server.yml --limit app_servers
```

Set `ssh_port` and `ufw_allowed_tcp_ports` before running if SSH does not use port 22. Review the firewall rules and confirm the SSH key path and server access before enabling UFW.

## Vault and Kubernetes deployment

Copy `vault_example.yml` to `vault.yml`, replace all example values, then encrypt the local file:

```sh
ansible-vault encrypt vault.yml
ansible-playbook --syntax-check deploy-k8s.yml
ansible-playbook deploy-k8s.yml --vault-password-file /secure/path/vault-password -e image_tag=COMMIT_SHA -e registry_image=registry.example/group/project
```

The deployment playbook requires the `k8s/00-namespace.yaml` manifest and an encrypted `vault.yml`. Include `vault_database_url`, `vault_redis_url`, `vault_payment_webhook_secret`, `vault_razorpay_key_id`, `vault_razorpay_key_secret`, and `vault_rapido_api_key` in addition to the PostgreSQL, app-role, Redis, JWT, and registry credentials. Set Razorpay and Rapido credentials only when those providers are enabled. Use TLS-enabled managed PostgreSQL/Redis endpoints and keep all values protected in GitLab file variables. It renders the application Secret to a mode-0600 temporary file and marks every credential-bearing Ansible task `no_log: true`; the file is deleted after deployment. Image pull credentials are generated and applied in memory with logging disabled. Do not use `-vvvv` with production credentials.
