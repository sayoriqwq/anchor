import Foundation
import HTTPTypes
import OpenAPIRuntime
import OpenAPIURLSession

public struct AnchorAuthMiddleware: ClientMiddleware, Sendable {
    private let bearerToken: String
    private let callerHeaderValue: String?

    public init(bearerToken: String, callerHeaderValue: String? = #"{"_tag":"Board"}"#) {
        self.bearerToken = bearerToken
        self.callerHeaderValue = callerHeaderValue
    }

    public func intercept(
        _ request: HTTPRequest,
        body: HTTPBody?,
        baseURL: URL,
        operationID: String,
        next: @Sendable (HTTPRequest, HTTPBody?, URL) async throws -> (HTTPResponse, HTTPBody?)
    ) async throws -> (HTTPResponse, HTTPBody?) {
        var request = request
        request.headerFields[.authorization] = "Bearer \(bearerToken)"
        if let callerHeaderValue, let callerField = HTTPField.Name("x-anchor-caller") {
            request.headerFields[callerField] = callerHeaderValue
        }
        return try await next(request, body, baseURL)
    }
}

public enum AnchorAPIClientFactory {
    public static func makeClient(
        baseURL: URL,
        bearerToken: String,
        callerHeaderValue: String? = #"{"_tag":"Board"}"#,
        session: URLSession? = nil
    ) -> Client {
        let transport: URLSessionTransport
        if let session {
            transport = URLSessionTransport(configuration: .init(session: session))
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.timeoutIntervalForRequest = 15
            config.timeoutIntervalForResource = 30
            config.waitsForConnectivity = false
            transport = URLSessionTransport(configuration: .init(session: URLSession(configuration: config)))
        }
        return Client(
            serverURL: baseURL,
            transport: transport,
            middlewares: [AnchorAuthMiddleware(bearerToken: bearerToken, callerHeaderValue: callerHeaderValue)]
        )
    }
}
