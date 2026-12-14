# ClusterFuzzLite build image — OpenSSF Scorecard detects fuzzing via this file.
# Uses the OSS-Fuzz JavaScript base builder (Jazzer.js), which provides
# `compile_javascript_fuzzer`. See build.sh for the fuzz targets.
# Digest-pinned (Scorecard Pinned-Dependencies); dependabot's docker ecosystem
# refreshes the pin so it tracks upstream instead of rotting.
FROM gcr.io/oss-fuzz-base/base-builder-javascript@sha256:585d97335a3ccaa8c298b3397f479f0a3801d3873a0b74c9f7fce411d0e0a917
COPY . $SRC/browser-bridge
WORKDIR $SRC/browser-bridge
COPY .clusterfuzzlite/build.sh $SRC/build.sh
