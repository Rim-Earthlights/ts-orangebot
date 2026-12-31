#!/bin/sh
#
# AI チャットの run_python ツールが使うイメージをビルドする。
# bot は起動時にイメージの有無を見るので、初めてビルドしたあとは bot を再起動する。
#
# 使い方:
#   ./containers/python/build.sh
#
set -eu

DIR="$(cd "$(dirname "$0")" && pwd)"
IMAGE="localhost/orangebot-python:latest"

echo "building $IMAGE ..."
# Python 本体の修正を取り込めるよう、ベースイメージは毎回新しいものを確かめる
podman build --pull=newer -t "$IMAGE" -f "$DIR/Containerfile" "$DIR"
echo "done: $IMAGE"
