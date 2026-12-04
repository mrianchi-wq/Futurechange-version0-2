# FutureChange Android debug APK

This branch adds a single Android debug build of the existing FutureChange web client using Capacitor. It does not replace or modify the `main` branch.

## Build

The GitHub Actions workflow `FutureChange Android debug APK` builds the web workspace, generates the Android project, syncs the web assets, assembles `app-debug.apk`, and uploads one artifact named `FutureChange-Android-Debug`.

## Important runtime limitation

The current repository has a web client and a Node.js API, but no production API hosting or deployment is configured. The APK bundles the web client only. Authentication, workspaces, private resources, and other API-backed features will not work in the APK until a reachable HTTPS API is configured with the GitHub Actions repository variable `VITE_API_BASE_URL` and the API is deployed with its required database and security configuration. Do not enter real personal, CV, identity, or payment information into this debug build.

This is an unsigned debug APK for testing, not a Play Store or production release.
