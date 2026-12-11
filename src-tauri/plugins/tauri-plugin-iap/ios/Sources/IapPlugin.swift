// StoreKit 2 in-app purchases (BalauDeck supporter tiers + tips).
// StoreKit verifies every transaction's signature on-device; we only count
// `.verified` ones that haven't been revoked (refunded).

import StoreKit
import Tauri
import UIKit
import WebKit

class ProductsArgs: Decodable {
  let ids: [String]
  /// Auto-renewable subscriptions. StoreKit looks them up like any product;
  /// they're a separate list only because Play queries them as SUBS.
  let subs: [String]?
}

class PurchaseArgs: Decodable {
  let id: String
}

class IapPlugin: Plugin {
  private var updates: Task<Void, Never>?

  override func load(webview: WKWebView) {
    // Finish transactions that complete outside a purchase() call (Ask to Buy,
    // interrupted purchases, purchases made on another device).
    updates = Task.detached {
      for await result in Transaction.updates {
        if case .verified(let transaction) = result {
          await transaction.finish()
        }
      }
    }
  }

  deinit {
    updates?.cancel()
  }

  @objc public func products(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ProductsArgs.self)
    Task {
      do {
        let products = try await Product.products(for: args.ids + (args.subs ?? []))
        let list: [[String: Any]] = products.map { p in
          [
            "id": p.id,
            "title": p.displayName,
            "description": p.description,
            "price": p.displayPrice,
          ]
        }
        invoke.resolve(["products": list])
      } catch {
        invoke.reject(error.localizedDescription)
      }
    }
  }

  @objc public func purchase(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PurchaseArgs.self)
    Task {
      do {
        guard let product = try await Product.products(for: [args.id]).first else {
          invoke.reject("This item isn't available in the App Store right now.")
          return
        }
        switch try await product.purchase() {
        case .success(let verification):
          guard case .verified(let transaction) = verification else {
            invoke.reject("The App Store couldn't verify this purchase.")
            return
          }
          await transaction.finish()
          invoke.resolve(["status": "purchased", "productId": transaction.productID])
        case .pending:
          invoke.resolve(["status": "pending"])
        case .userCancelled:
          invoke.resolve(["status": "cancelled"])
        @unknown default:
          invoke.resolve(["status": "cancelled"])
        }
      } catch {
        invoke.reject(error.localizedDescription)
      }
    }
  }

  /// Owned tiers + active subscriptions, plus any subscription ever bought:
  /// BalauDeck keeps the supporter perks for good once someone has subscribed,
  /// even after it lapses (Transaction.all still lists expired renewals).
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

  @objc public func entitlements(_ invoke: Invoke) throws {
    Task {
      invoke.resolve(["owned": await owned()])
    }
  }

  @objc public func restore(_ invoke: Invoke) throws {
    Task {
      do {
        try await AppStore.sync()
      } catch {
        invoke.reject(error.localizedDescription)
        return
      }
      invoke.resolve(["owned": await owned()])
    }
  }
}

@_cdecl("init_plugin_iap")
func initPlugin() -> Plugin {
  return IapPlugin()
}
