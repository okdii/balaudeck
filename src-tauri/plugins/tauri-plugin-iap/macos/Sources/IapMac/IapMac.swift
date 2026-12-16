// StoreKit 2 for the Mac App Store build — same behaviour as
// ios/Sources/IapPlugin.swift, exposed as C functions for src/macos.rs.
//
// Every entry point takes an opaque `ctx` and a callback, and calls the
// callback EXACTLY ONCE: ok=1 with a JSON object, or ok=0 with an error message.
// Rust owns `ctx` (a boxed channel sender) and frees it in the callback.

import Foundation
import StoreKit

public typealias IapCallback = @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>?) -> Void

/// Raw pointers aren't Sendable; this only carries Rust's opaque context
/// through a Task to the single callback.
private struct Reply: @unchecked Sendable {
  let ctx: UnsafeMutableRawPointer?
  let cb: IapCallback

  func ok(_ obj: [String: Any]) {
    let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
    let s = String(data: data, encoding: .utf8) ?? "{}"
    s.withCString { cb(ctx, 1, $0) }
  }

  func fail(_ msg: String) {
    msg.withCString { cb(ctx, 0, $0) }
  }
}

private var updates: Task<Void, Never>?

/// Finish transactions that complete outside a purchase() call (Ask to Buy,
/// interrupted purchases, purchases made on another device). Call once.
@_cdecl("iap_listen")
public func iapListen() {
  guard updates == nil else { return }
  updates = Task.detached {
    for await result in Transaction.updates {
      if case .verified(let transaction) = result {
        await transaction.finish()
      }
    }
  }
}

/// `idsJson`: a JSON array of product ids (one-time + subscriptions together).
@_cdecl("iap_products")
public func iapProducts(_ idsJson: UnsafePointer<CChar>, _ ctx: UnsafeMutableRawPointer?, _ cb: IapCallback) {
  let r = Reply(ctx: ctx, cb: cb)
  let raw = String(cString: idsJson)
  guard let ids = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String] else {
    r.fail("bad product id list")
    return
  }
  Task {
    do {
      let products = try await Product.products(for: ids)
      let list: [[String: Any]] = products.map { p in
        ["id": p.id, "title": p.displayName, "description": p.description, "price": p.displayPrice]
      }
      r.ok(["products": list])
    } catch {
      r.fail(error.localizedDescription)
    }
  }
}

@_cdecl("iap_purchase")
public func iapPurchase(_ id: UnsafePointer<CChar>, _ ctx: UnsafeMutableRawPointer?, _ cb: IapCallback) {
  let r = Reply(ctx: ctx, cb: cb)
  let productId = String(cString: id)
  Task {
    do {
      guard let product = try await Product.products(for: [productId]).first else {
        r.fail("This item isn't available in the App Store right now.")
        return
      }
      switch try await product.purchase() {
      case .success(let verification):
        guard case .verified(let transaction) = verification else {
          r.fail("The App Store couldn't verify this purchase.")
          return
        }
        await transaction.finish()
        r.ok(["status": "purchased", "productId": transaction.productID])
      case .pending:
        r.ok(["status": "pending"])
      case .userCancelled:
        r.ok(["status": "cancelled"])
      @unknown default:
        r.ok(["status": "cancelled"])
      }
    } catch {
      r.fail(error.localizedDescription)
    }
  }
}

/// Owned tiers + active subscriptions, plus any subscription ever bought
/// (supporter perks stay after a subscription lapses).
private func owned() async -> [String] {
  var ids = Set<String>()
  for await result in Transaction.currentEntitlements {
    if case .verified(let t) = result, t.revocationDate == nil {
      ids.insert(t.productID)
    }
  }
  for await result in Transaction.all {
    if case .verified(let t) = result, t.revocationDate == nil, t.productType == .autoRenewable {
      ids.insert(t.productID)
    }
  }
  return Array(ids)
}

@_cdecl("iap_entitlements")
public func iapEntitlements(_ ctx: UnsafeMutableRawPointer?, _ cb: IapCallback) {
  let r = Reply(ctx: ctx, cb: cb)
  Task {
    r.ok(["owned": await owned()])
  }
}

@_cdecl("iap_restore")
public func iapRestore(_ ctx: UnsafeMutableRawPointer?, _ cb: IapCallback) {
  let r = Reply(ctx: ctx, cb: cb)
  Task {
    do {
      try await AppStore.sync()
    } catch {
      r.fail(error.localizedDescription)
      return
    }
    r.ok(["owned": await owned()])
  }
}
