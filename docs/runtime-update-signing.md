# Sign Runtime source releases

Provision an `update-signers` file in each installation's Runtime data directory through a trusted channel before installing this updater. Each line contains a release principal and its SSH public key in the Git allowed signers format, for example `runtime-release namespaces="git" ssh-ed25519 <public-key>`. Keep signing private keys on the release machine. During rotation, distribute the new public key before signing with it.

After merging a release, sign the exact tip of `main` and publish its annotated tag. Set `PERKOS_RELEASE_SSH_KEY` to the path to the approved private signing key.

```sh
git fetch origin main
release_commit=$(git rev-parse --verify 'FETCH_HEAD^{commit}')
release_tag="runtime-release-$release_commit"
git -c gpg.format=ssh -c "user.signingkey=$PERKOS_RELEASE_SSH_KEY" \
  tag -s -m "Runtime release $release_commit" "$release_tag" "$release_commit"
git push origin "refs/tags/$release_tag"
```

Runtime fetches the tag for the selected commit and verifies it using the installed signers file before opening the update checkout or running its build. An unsigned or untrusted release remains pending. Existing updaters use their existing checks until they are upgraded. Bootstrap the first signed updater through the existing trusted deployment process.
