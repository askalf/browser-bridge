# ClusterFuzzLite build image — OpenSSF Scorecard detects fuzzing via this file.
# Uses the OSS-Fuzz JavaScript base builder (Jazzer.js), which provides
# `compile_javascript_fuzzer`. See build.sh for the fuzz targets.
# Digest-pinned (Scorecard Pinned-Dependencies); dependabot's docker ecosystem
# refreshes the pin so it tracks upstream instead of rotting.
FROM gcr.io/oss-fuzz-base/base-builder-javascript@sha256:73b8e2bb3fe4043a34d1e900fa1eddf85c872124777c9f73845c509d95b9348e
COPY . $SRC/browser-bridge
WORKDIR $SRC/browser-bridge
COPY .clusterfuzzlite/build.sh $SRC/build.sh
