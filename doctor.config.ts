export default {
  ignore: {
    files: ['dist-pages/**', 'Frameworks/**'],
    overrides: [
      {
        // Runtime acquisition initializes storage; receipt scans must await it before checking availability.
        files: ['desktop/durable-runtime/host.ts'],
        rules: ['react-doctor/async-defer-await'],
      },
      {
        // SSE must await each read and socket drain to preserve order and bound slow-client buffering.
        files: ['src/server/package-ui-events.ts'],
        rules: ['react-doctor/async-await-in-loop'],
      },
      {
        // Cursor replay mutates one Initiative session document on Durable's serial Session line.
        files: ['desktop/durable-runtime/input-admission.ts'],
        rules: ['react-doctor/async-await-in-loop'],
      },
      {
        // Each update reads and replaces the same inventory after the preceding mutation commits.
        files: ['components/packages/service/manager.ts'],
        rules: ['react-doctor/async-await-in-loop'],
      },
      {
        // Components acquire and bind shared Harness resources in order. Stop on failure before
        // acquiring later owners or advancing disposal past a resource that failed to release.
        files: [
          'desktop/durable-runtime/packages.ts',
          'desktop/durable-runtime/package-resources.ts',
        ],
        rules: ['react-doctor/async-await-in-loop'],
      },
      {
        files: ['src/desktop-host/composer-attachments.ts'],
        rules: ['react-doctor/path-traversal-risk'],
      },
      {
        files: ['src/app/features/pi-extensions/pi-extension-dialog-card.tsx'],
        rules: ['react-doctor/no-loading-flag-reset-outside-finally'],
      },
    ],
  },
  rules: {
    // These packages are load-time/native packaging roots. Static imports are intentionally absent.
    'deslop/unused-dependency': 'off',

    // Howcode's large surfaces are orchestration components with feature-owned children. Biome's
    // enforced complexity limit remains the structural gate; raw line and boolean counts are not.
    'react-doctor/no-giant-component': 'off',
    'react-doctor/no-many-boolean-props': 'off',

    // The Pages site is a single static entry by design. Its local components do not affect app HMR.
    'react-doctor/no-multi-comp': 'off',

    // These effects synchronize imperative parent-owned refs/overlays after committed async data.
    // Moving them into render or event paths would publish stale, uncommitted state instead.
    'react-doctor/no-pass-data-to-parent': 'off',
    'react-doctor/no-pass-live-state-to-parent': 'off',
    'react-doctor/no-prop-callback-in-effect': 'off',

    // Long-lived controller surfaces reset feature-local transient state when their ownership props
    // change. Remounting those surfaces would also discard unrelated drafts, focus, and scroll state.
    'react-doctor/no-adjust-state-on-prop-change': 'off',
  },
}
