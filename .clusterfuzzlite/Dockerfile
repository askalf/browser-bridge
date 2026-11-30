# ClusterFuzzLite build image — OpenSSF Scorecard detects fuzzing via this file.
# Uses the OSS-Fuzz JavaScript base builder (Jazzer.js), which provides
# `compile_javascript_fuzzer`. See build.sh for the fuzz targets.
# Digest-pinned (Scorecard Pinned-Dependencies); dependabot's docker ecosystem
# refreshes the pin so it tracks upstream instead of rotting.
FROM gcr.io/oss-fuzz-base/base-builder-javascript@sha256:4b6edd5f1fd6d3227815f98896c3d30721138c6143ecf107dd656e5b59d23a50
COPY . $SRC/browser-bridge
WORKDIR $SRC/browser-bridge
COPY .clusterfuzzlite/build.sh $SRC/build.sh
