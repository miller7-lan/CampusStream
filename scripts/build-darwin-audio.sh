#!/bin/sh
# Requires the macOS 13+ SDK and Swift compiler in Xcode Command Line Tools.
set -eu
cd "$(dirname "$0")/../host-agent/native"
xcrun swiftc -O -parse-as-library system_audio.swift -o system_audio
