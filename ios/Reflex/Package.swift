// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "Reflex",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "ZooCore", targets: ["ZooCore"]),
        .executable(name: "zoo-reflex", targets: ["ZooReflexCLI"]),
    ],
    targets: [
        .target(name: "ZooCore"),
        .target(name: "ZooFixtures", dependencies: ["ZooCore"]),
        .target(name: "ZooIntrospection", dependencies: ["ZooCore", "ZooFixtures"]),
        .executableTarget(name: "ZooReflexCLI", dependencies: ["ZooCore", "ZooFixtures", "ZooIntrospection"]),
        .testTarget(name: "ZooCoreTests", dependencies: ["ZooCore", "ZooFixtures", "ZooReflexCLI"],
                    resources: [.copy("Journeys")]),
    ]
)
