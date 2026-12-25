// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "AnchorMacOS",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .library(name: "AnchorAPI", targets: ["AnchorAPI"]),
        .library(name: "AnchorCore", targets: ["AnchorCore"]),
        .executable(name: "AnchorApp", targets: ["AnchorApp"]),
    ],
    dependencies: [
        .package(url: "https://github.com/apple/swift-collections", "1.1.4"..<"1.4.0"),
        .package(url: "https://github.com/apple/swift-http-types", from: "1.9.0"),
        .package(url: "https://github.com/apple/swift-openapi-generator", from: "1.14.0"),
        .package(url: "https://github.com/apple/swift-openapi-runtime", from: "1.13.0"),
        .package(url: "https://github.com/apple/swift-openapi-urlsession", from: "1.4.0"),
        .package(url: "https://github.com/sindresorhus/LaunchAtLogin-Modern", from: "1.1.0"),
        .package(url: "https://github.com/Recouse/EventSource", from: "0.1.10"),
    ],
    targets: [
        .target(
            name: "AnchorAPI",
            dependencies: [
                .product(name: "HTTPTypes", package: "swift-http-types"),
                .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
                .product(name: "OpenAPIURLSession", package: "swift-openapi-urlsession"),
            ],
            plugins: [
                .plugin(name: "OpenAPIGenerator", package: "swift-openapi-generator"),
            ]
        ),
        .target(
            name: "AnchorCore",
            dependencies: [
                "AnchorAPI",
                .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
                .product(name: "OpenAPIURLSession", package: "swift-openapi-urlsession"),
                .product(name: "EventSource", package: "EventSource"),
            ]
        ),
        .executableTarget(
            name: "AnchorApp",
            dependencies: [
                "AnchorCore",
                .product(name: "LaunchAtLogin", package: "LaunchAtLogin-Modern"),
            ],
            swiftSettings: [
                .defaultIsolation(MainActor.self),
            ]
        ),
        .testTarget(
            name: "AnchorCoreTests",
            dependencies: [
                "AnchorCore",
                "AnchorAPI",
            ]
        ),
    ]
)
