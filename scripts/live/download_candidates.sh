#!/bin/sh
# Downloads the brain-model shortlist GGUFs (Q4_K_M) into D:\models\<name>\ at a PINNED hub revision and verifies sha256 against the hub LFS hash.
# Resumable (curl -C -). Usage: sh scripts/live/download_candidates.sh [name ...]   (no args = all)
set -u
ROOT=${MODELS_ROOT:-/d/models}
# name | repo | revision | file | size | sha256
TABLE='qwen3.5-4b|unsloth/Qwen3.5-4B-GGUF|e87f176479d0855a907a41277aca2f8ee7a09523|Qwen3.5-4B-Q4_K_M.gguf|2740937888|00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4
qwen3.5-2b|unsloth/Qwen3.5-2B-GGUF|f6d5376be1edb4d416d56da11e5397a961aca8ae|Qwen3.5-2B-Q4_K_M.gguf|1280835840|aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223
qwen3-4b-instruct-2507|unsloth/Qwen3-4B-Instruct-2507-GGUF|a06e946bb6b655725eafa393f4a9745d460374c9|Qwen3-4B-Instruct-2507-Q4_K_M.gguf|2497281120|3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597
phi-4-mini|unsloth/Phi-4-mini-instruct-GGUF|78eb92a46fc37e6b524df991ed9aca9bc6aa7b80|Phi-4-mini-instruct-Q4_K_M.gguf|2491874272|88c00229914083cd112853aab84ed51b87bdf6b9ce42f532d8c85c7c63b1730a
granite-4.0-micro|ibm-granite/granite-4.0-micro-GGUF|55cded3dcb8ab9f0fdd5373f4e960ffb7fda1c61|granite-4.0-micro-Q4_K_M.gguf|2099502528|97c417dcc0534b0737c74016fb2af083cb17c3b51eaac621192d23961b7024eb'
echo "$TABLE" | while IFS='|' read -r name repo rev file size sha; do
  if [ $# -gt 0 ]; then case " $* " in *" $name "*) ;; *) continue;; esac; fi
  dir="$ROOT/$name"; mkdir -p "$dir"
  for i in 1 2 3 4 5 6; do
    have=$(stat -c %s "$dir/$file" 2>/dev/null || echo 0)
    [ "$have" = "$size" ] && break
    curl -L -s -S -C - -o "$dir/$file" "https://huggingface.co/$repo/resolve/$rev/$file" || sleep 5
  done
  got=$(sha256sum "$dir/$file" | cut -d' ' -f1)
  if [ "$got" = "$sha" ]; then echo "OK   $name $file $size sha256=$got rev=$rev"; else echo "FAIL $name sha256=$got expected=$sha"; fi
done
