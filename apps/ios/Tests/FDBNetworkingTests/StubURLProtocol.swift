import Foundation
import os

struct StubHTTPResponse: Sendable {
    let statusCode: Int
    let headers: [String: String]
    let bodyChunks: [Data]
    let error: (any Error)?
    let trailingError: (any Error)?
    let hangAfterChunks: Bool

    init(
        statusCode: Int,
        headers: [String: String] = ["Content-Type": "application/json"],
        body: Data = Data()
    ) {
        self.statusCode = statusCode
        self.headers = headers
        self.bodyChunks = body.isEmpty ? [] : [body]
        self.error = nil
        self.trailingError = nil
        self.hangAfterChunks = false
    }

    init(
        statusCode: Int,
        headers: [String: String] = ["Content-Type": "application/json"],
        json: String
    ) {
        self.init(statusCode: statusCode, headers: headers, body: Data(json.utf8))
    }

    init(
        statusCode: Int,
        headers: [String: String],
        chunks: [String]
    ) {
        self.statusCode = statusCode
        self.headers = headers
        self.bodyChunks = chunks.map { Data($0.utf8) }
        self.error = nil
        self.trailingError = nil
        self.hangAfterChunks = false
    }

    init(
        statusCode: Int,
        headers: [String: String],
        dataChunks: [Data],
        trailingError: (any Error)? = nil,
        hangAfterChunks: Bool = false
    ) {
        self.statusCode = statusCode
        self.headers = headers
        self.bodyChunks = dataChunks
        self.error = nil
        self.trailingError = trailingError
        self.hangAfterChunks = hangAfterChunks
    }

    static func failure(_ error: any Error) -> StubHTTPResponse {
        StubHTTPResponse(error: error)
    }

    private init(error: any Error) {
        self.statusCode = 0
        self.headers = [:]
        self.bodyChunks = []
        self.error = error
        self.trailingError = nil
        self.hangAfterChunks = false
    }
}

struct CapturedHTTPRequest: Sendable {
    let method: String
    let url: URL
    let headers: [String: String]
    let body: Data

    func header(_ name: String) -> String? {
        let lower = name.lowercased()
        return headers.first { $0.key.lowercased() == lower }?.value
    }

    var bodyString: String {
        String(decoding: body, as: UTF8.self)
    }
}

/// Parallel-safe `URLProtocol` stub isolated per test by unique host name.
final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (CapturedHTTPRequest) -> StubHTTPResponse

    private static let handlers = OSAllocatedUnfairLock<[String: Handler]>(initialState: [:])

    static func register(host: String, handler: @escaping Handler) {
        handlers.withLock { $0[host.lowercased()] = handler }
    }

    static func unregister(host: String) {
        _ = handlers.withLock { $0.removeValue(forKey: host.lowercased()) }
    }

    static func makeSession(delegate: (any URLSessionDelegate)? = nil) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        return URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        guard let url = request.url, let host = url.host?.lowercased() else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }

        let handler = Self.handlers.withLock { $0[host] }
        guard let handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }

        let captured = CapturedHTTPRequest(
            method: request.httpMethod ?? "GET",
            url: url,
            headers: request.allHTTPHeaderFields ?? [:],
            body: Self.readBody(from: request)
        )

        let stub = handler(captured)
        if let error = stub.error {
            client?.urlProtocol(self, didFailWithError: error)
            return
        }

        guard let httpResponse = HTTPURLResponse(
            url: url,
            statusCode: stub.statusCode,
            httpVersion: "HTTP/1.1",
            headerFields: stub.headers
        ) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }

        client?.urlProtocol(self, didReceive: httpResponse, cacheStoragePolicy: .notAllowed)
        for chunk in stub.bodyChunks {
            client?.urlProtocol(self, didLoad: chunk)
        }
        if let trailingError = stub.trailingError {
            // Allow URLSession's async didReceive(response:completionHandler:) handshake to flush
            // delivered chunks to URLSessionDataDelegate before simulating a mid-stream socket drop.
            let protocolClient = client
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + .milliseconds(15)) { [weak self] in
                guard let self else { return }
                protocolClient?.urlProtocol(self, didFailWithError: trailingError)
            }
            return
        }
        if stub.hangAfterChunks {
            return
        }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    private static func readBody(from request: URLRequest) -> Data {
        if let body = request.httpBody {
            return body
        }
        guard let stream = request.httpBodyStream else {
            return Data()
        }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count > 0 {
                data.append(buffer, count: count)
            } else {
                break
            }
        }
        return data
    }
}
