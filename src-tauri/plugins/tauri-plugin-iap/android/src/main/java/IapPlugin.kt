package com.okdii.balaudeck.iap

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.android.billingclient.api.AcknowledgePurchaseParams
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.ConsumeParams
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.PurchasesUpdatedListener
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams

@InvokeArg
class ProductsArgs {
  var ids: List<String> = emptyList()
  /** Auto-renewable subscriptions (queried as SUBS). */
  var subs: List<String> = emptyList()
}

@InvokeArg
class PurchaseArgs {
  lateinit var id: String
  /** Tips are consumable (can be bought again); supporter tiers are not. */
  var consumable: Boolean = false
  var subscription: Boolean = false
}

/**
 * Google Play Billing for BalauDeck's supporter tiers + tips. Purchases are
 * acknowledged (non-consumables) or consumed (tips) right away — Play refunds
 * anything left unacknowledged for 3 days.
 */
@TauriPlugin
class IapPlugin(private val activity: Activity) : Plugin(activity), PurchasesUpdatedListener {
  private var pending: Invoke? = null
  private var pendingConsumable = false

  private val client: BillingClient = BillingClient.newBuilder(activity)
    .setListener(this)
    .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
    .enableAutoServiceReconnection()
    .build()

  private fun ready(invoke: Invoke, then: () -> Unit) {
    if (client.isReady) return then()
    client.startConnection(object : BillingClientStateListener {
      override fun onBillingSetupFinished(result: BillingResult) {
        if (result.responseCode == BillingClient.BillingResponseCode.OK) then()
        else invoke.reject("Google Play Billing isn't available: ${result.debugMessage}")
      }

      override fun onBillingServiceDisconnected() {}
    })
  }

  private fun details(
    ids: List<String>,
    type: String,
    cb: (BillingResult, List<ProductDetails>) -> Unit,
  ) {
    if (ids.isEmpty()) {
      return cb(BillingResult.newBuilder().setResponseCode(BillingClient.BillingResponseCode.OK).build(), emptyList())
    }
    val params = QueryProductDetailsParams.newBuilder()
      .setProductList(ids.map {
        QueryProductDetailsParams.Product.newBuilder()
          .setProductId(it)
          .setProductType(type)
          .build()
      })
      .build()
    client.queryProductDetailsAsync(params) { result, list -> cb(result, list.productDetailsList) }
  }

  /** The base-plan offer of a subscription (no promo offer id). */
  private fun baseOffer(d: ProductDetails) =
    d.subscriptionOfferDetails?.firstOrNull { it.offerId == null } ?: d.subscriptionOfferDetails?.firstOrNull()

  private fun price(d: ProductDetails): String =
    d.oneTimePurchaseOfferDetails?.formattedPrice
      ?: baseOffer(d)?.pricingPhases?.pricingPhaseList?.lastOrNull()?.formattedPrice
      ?: ""

  @Command
  fun products(invoke: Invoke) {
    val args = invoke.parseArgs(ProductsArgs::class.java)
    ready(invoke) {
      details(args.ids, BillingClient.ProductType.INAPP) { result, inapp ->
        if (result.responseCode != BillingClient.BillingResponseCode.OK) {
          invoke.reject(result.debugMessage)
          return@details
        }
        details(args.subs, BillingClient.ProductType.SUBS) { r2, subs ->
          if (r2.responseCode != BillingClient.BillingResponseCode.OK) {
            invoke.reject(r2.debugMessage)
            return@details
          }
          val out = JSArray()
          for (d in inapp + subs) {
            out.put(JSObject().apply {
              put("id", d.productId)
              put("title", d.name)
              put("description", d.description)
              put("price", price(d))
            })
          }
          invoke.resolve(JSObject().apply { put("products", out) })
        }
      }
    }
  }

  @Command
  fun purchase(invoke: Invoke) {
    val args = invoke.parseArgs(PurchaseArgs::class.java)
    if (pending != null) return invoke.reject("Another purchase is in progress.")
    ready(invoke) {
      val type = if (args.subscription) BillingClient.ProductType.SUBS else BillingClient.ProductType.INAPP
      details(listOf(args.id), type) { result, list ->
        val d = list.firstOrNull()
        if (result.responseCode != BillingClient.BillingResponseCode.OK || d == null) {
          invoke.reject("This item isn't available on Google Play right now.")
          return@details
        }
        pending = invoke
        pendingConsumable = args.consumable
        val pdp = BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(d)
        if (args.subscription) {
          val offer = baseOffer(d)
          if (offer == null) {
            pending = null
            invoke.reject("This subscription isn't available on Google Play right now.")
            return@details
          }
          pdp.setOfferToken(offer.offerToken)
        }
        val flow = BillingFlowParams.newBuilder()
          .setProductDetailsParamsList(listOf(pdp.build()))
          .build()
        activity.runOnUiThread {
          val r = client.launchBillingFlow(activity, flow)
          if (r.responseCode != BillingClient.BillingResponseCode.OK) {
            pending = null
            invoke.reject(r.debugMessage.ifEmpty { "Couldn't start the purchase." })
          }
        }
      }
    }
  }

  override fun onPurchasesUpdated(result: BillingResult, purchases: MutableList<Purchase>?) {
    val invoke = pending
    pending = null
    when (result.responseCode) {
      BillingClient.BillingResponseCode.OK -> {
        val p = purchases?.firstOrNull()
        if (p == null) {
          invoke?.resolve(JSObject().apply { put("status", "cancelled") })
          return
        }
        if (p.purchaseState == Purchase.PurchaseState.PURCHASED) {
          settle(p, pendingConsumable)
          invoke?.resolve(JSObject().apply {
            put("status", "purchased")
            put("productId", p.products.firstOrNull() ?: "")
          })
        } else {
          invoke?.resolve(JSObject().apply { put("status", "pending") })
        }
      }
      BillingClient.BillingResponseCode.USER_CANCELED ->
        invoke?.resolve(JSObject().apply { put("status", "cancelled") })
      BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED ->
        invoke?.resolve(JSObject().apply { put("status", "owned") })
      else -> invoke?.reject(result.debugMessage.ifEmpty { "Purchase failed (${result.responseCode})." })
    }
  }

  /** Acknowledge a non-consumable, or consume a tip so it can be bought again. */
  private fun settle(p: Purchase, consumable: Boolean) {
    if (consumable) {
      client.consumeAsync(ConsumeParams.newBuilder().setPurchaseToken(p.purchaseToken).build()) { _, _ -> }
    } else if (!p.isAcknowledged) {
      client.acknowledgePurchase(
        AcknowledgePurchaseParams.newBuilder().setPurchaseToken(p.purchaseToken).build()
      ) { _ -> }
    }
  }

  private fun query(type: String, cb: (BillingResult, List<Purchase>) -> Unit) =
    client.queryPurchasesAsync(QueryPurchasesParams.newBuilder().setProductType(type).build(), cb)

  /** Owned one-time tiers + active subscriptions. */
  private fun owned(invoke: Invoke) {
    ready(invoke) {
      query(BillingClient.ProductType.INAPP) { result, inapp ->
        if (result.responseCode != BillingClient.BillingResponseCode.OK) {
          invoke.reject(result.debugMessage)
          return@query
        }
        query(BillingClient.ProductType.SUBS) { r2, subs ->
          if (r2.responseCode != BillingClient.BillingResponseCode.OK) {
            invoke.reject(r2.debugMessage)
            return@query
          }
          val ids = JSArray()
          for (p in inapp + subs) {
            if (p.purchaseState != Purchase.PurchaseState.PURCHASED) continue
            // Tips ("…tip…") are consumed; anything else owned is a supporter tier.
            val tip = p.products.any { it.contains(".tip.") }
            settle(p, tip)
            if (!tip) p.products.forEach { ids.put(it) }
          }
          invoke.resolve(JSObject().apply { put("owned", ids) })
        }
      }
    }
  }

  @Command
  fun entitlements(invoke: Invoke) = owned(invoke)

  /** Play keeps purchases on the account; re-querying is the restore. */
  @Command
  fun restore(invoke: Invoke) = owned(invoke)
}
