# ClusterFuzzLite build image — OpenSSF Scorecard detects fuzzing via this file.
# Uses the OSS-Fuzz JavaScript base builder (Jazzer.js), which provides
# `compile_javascript_fuzzer`. See build.sh for the fuzz targets.
# Digest-pinned (Scorecard Pinned-Dependencies); dependabot's docker ecosystem
# refreshes the pin so it tracks upstream instead of rotting.
FROM gcr.io/oss-fuzz-base/base-builder-javascript@sha256:06748ef2b07334ad2e40e0d20295b17501c9280601b792d62dcc26d6c1374648
COPY . $SRC/browser-bridge
WORKDIR $SRC/browser-bridge
COPY .clusterfuzzlite/build.sh $SRC/build.sh
