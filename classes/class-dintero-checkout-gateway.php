<?php //phpcs:ignore
/**
 * Class for Dintero Checkout Gateway.
 *
 * @package Dintero_Checkout/Classes
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

if ( class_exists( 'WC_Payment_Gateway' ) ) {

	/**
	 * Class Dintero_Checkout_Gateway
	 */
	class Dintero_Checkout_Gateway extends WC_Payment_Gateway {

		/**
		 * Whether test mode is enabled.
		 *
		 * @var boolean
		 */
		public $test_mode;
		/**
		 * Whether logging to WC log is enabled.
		 *
		 * @var boolean
		 */
		public $logging;
		/**
		 * Checkout form factor.
		 *
		 * @var string
		 */
		public $form_factor;

		/**
		 * Class constructor.
		 */
		public function __construct() {
			$this->id                 = 'dintero_checkout';
			$this->method_title       = __( 'Dintero Checkout', 'dintero-checkout-for-woocommerce' );
			$this->method_description = __( 'Dintero Checkout', 'dintero-checkout-for-woocommerce' );
			$this->supports           = apply_filters(
				$this->id . '_supports',
				array(
					'products',
					'refunds',
					'subscriptions',
					'subscription_cancellation',
					'subscription_suspension',
					'subscription_reactivation',
					'subscription_amount_changes',
					'subscription_date_changes',
					'subscription_payment_method_change',
					'subscription_payment_method_change_customer',
					'subscription_payment_method_change_admin',
					'multiple_subscriptions',
				)
			);
			$this->init_form_fields();
			$this->init_settings();
			$this->title       = $this->get_option( 'redirect_title' );
			$this->description = $this->get_option( 'redirect_description' );
			$this->enabled     = $this->get_option( 'enabled' );
			$this->test_mode   = 'yes' === $this->get_option( 'test_mode' );
			$this->logging     = 'yes' === $this->get_option( 'logging' );
			$this->has_fields  = false;

			// Migrate existing settings to use the new "checkout_flow" setting.
			if ( ! isset( $this->settings['checkout_flow'] ) ) {
				$checkout_type = $this->settings['checkout_type'] ?? 'express'; // embedded|express.
				$form_factor   = $this->settings['form_factor'] ?? 'redirect'; // express|redirect.
				$popout        = $this->settings['checkout_popout'] ?? 'no'; // yes|no.

				if ( 'embedded' === $form_factor ) {
					$display = 'yes' === $popout ? 'popout' : 'embedded';
					$flow    = "{$checkout_type}_{$display}";
				} else {
					$flow = 'checkout_redirect';
				}

				$this->update_option( 'checkout_flow', $flow );
				$this->settings['checkout_flow'] = $flow;
			}

			add_action(
				'woocommerce_update_options_payment_gateways_' . $this->id,
				array(
					$this,
					'process_admin_options',
				)
			);

			/**
			 * Adds cart_item_key to the order item's meta data to be used as a unique line id. This applies to both embedded and redirect flow.
			 */
			add_action( 'woocommerce_checkout_create_order_line_item', array( $this, 'create_order_line_item' ), 10, 2 );
			add_action( 'woocommerce_checkout_create_order_shipping_item', array( $this, 'create_order_shipping_item' ), 10, 3 );

			/**
			 * By default, a custom meta data will be displayed on the order page. Since the meta data _dintero_checkout_line_id is an implementation detail,
			 * we should hide it on the order page. The meta key has to be prefixed with an underscore (_) to also hide the meta data beyond the order page (e.g., in emails, PDF documents).
			 */
			add_filter( 'woocommerce_hidden_order_itemmeta', array( $this, 'hidden_order_itemmeta' ) );
			// Add billing organization number to the order admin page.
			add_action( 'woocommerce_admin_order_data_after_billing_address', array( $this, 'add_billing_org_nr' ) );
			// Add shipping email to the order admin page.
			add_action( 'woocommerce_admin_order_data_after_shipping_address', array( $this, 'add_shipping_email' ) );
		}

		/**
		 * Add line ID to uniquely identify order item.
		 *
		 * @param WC_Order_Item_Product $item The WC order item.
		 * @param string                $cart_item_key The order item's unique key.
		 *
		 * @return void
		 */
		public function create_order_line_item( $item, $cart_item_key ) {
			$item->add_meta_data( '_dintero_checkout_line_id', $cart_item_key, true );
		}

		/**
		 * Add line ID to uniquely identify order shipping item.
		 *
		 * @hook woocommerce_checkout_create_order_shipping_item
		 *
		 * @param WC_Order_Item_Shipping $item The WC order shipping item.
		 * @param string                 $package_key The shipping package key.
		 * @param array                  $package The shipping package.
		 *
		 * @return void
		 */
		public function create_order_shipping_item( $item, $package_key, $package ) {
			$chosen_shipping_methods = WC()->session->get( 'chosen_shipping_methods' );
			if ( empty( $chosen_shipping_methods[ $package_key ] ) ) {
				// Hashing an empty string would give every shipping item the same line id.
				return;
			}

			$shipping_id = $chosen_shipping_methods[ $package_key ];
			if ( isset( $package['seller_id'] ) ) {
				$shipping_id .= ":{$package['seller_id']}";
			}

			$item->add_meta_data( '_dintero_checkout_line_id', WC()->cart->generate_cart_id( $shipping_id ) );
		}

		/**
		 * Hide order line ID on the order page.
		 *
		 * @param array $hidden_meta The itemmeta.
		 * @return array
		 */
		public function hidden_order_itemmeta( $hidden_meta ) {
			$hidden_meta[] = '_dintero_checkout_line_id';
			return $hidden_meta;
		}

		/**
		 * Initialize settings fields.
		 *
		 * @return void
		 */
		public function init_form_fields() {
			$this->form_fields = Dintero_Settings_Fields::setting_fields();

			add_filter( 'woocommerce_order_button_text', array( 'Dintero_Settings_Fields', 'order_button_text' ) );
			add_filter( 'woocommerce_pay_order_button_text', array( 'Dintero_Settings_Fields', 'order_button_text' ) );
			add_action( 'update_option_woocommerce_dintero_checkout_settings', array( 'Dintero_Settings_Fields', 'maybe_update_access_token' ), 10, 2 );
		}


		/**
		 * Add payment gateway icon on the checkout page.
		 *
		 * @return string
		 */
		public function get_icon() {
			$settings = get_option( 'woocommerce_dintero_checkout_settings', array() );
			$variant  = $settings['branding_logo_color_mode'] ?? 'logomark';

			return '<img class="dintero-logos logo-variant-' . esc_attr( $variant ) . '" src="' . esc_attr( dintero_get_brand_image_url( $settings ) ) . '" style="max-width: 90%" alt="Dintero logo" />';
		}

		/**
		 * Check if payment method should be available.
		 *
		 * @return boolean
		 */
		public function is_available() {
			return apply_filters( 'dintero_checkout_is_available', $this->check_availability(), $this );
		}

		/**
		 * Check if the gateway should be available.
		 *
		 * This function is extracted to create the 'dintero_checkout_is_available' filter.
		 *
		 * @return bool
		 */
		private function check_availability() {
			if ( ! wc_string_to_bool( $this->enabled ) ) {
				return false;
			}

			if ( is_wc_endpoint_url( 'order-pay' ) ) {
				$order_id = absint( get_query_var( 'order-pay', 0 ) );
				$order    = wc_get_order( $order_id );
				if ( empty( $order ) || 0.0 === floatval( $order->get_total() ) ) {
					return false;
				}

				return true;
			}

			if ( ! isset( WC()->cart ) ) {
				return false;
			}

			return 0.0 < floatval( WC()->cart->total );
		}

		/**
		 * Process the payment and return the result.
		 *
		 * @param int $order_id WooCommerce order id.
		 * @return array An associative array containing the success status and redirect URL.
		 * @throws Exception If the payment processing fails.
		 */
		public function process_payment( $order_id ) {
			$order = wc_get_order( $order_id );

			$this->save_shipping_line_id( $order );

			try {
				if ( Dintero_Checkout_Subscription::is_change_payment_method() ) {
					return $this->process_redirect_payment( $order );
				}

				/* For all form factors, redirect is used for order-pay since the cart object (used for embedded) is not available. */
				if ( dwc_is_embedded( $this->settings ) && ! is_wc_endpoint_url( 'order-pay' ) ) {
					$result = $this->process_embedded_payment( $order );
				} else {
					$result = $this->process_redirect_payment( $order );
				}
			} catch ( Exception $e ) {
				// Unless explicitly specified, use a generic error message.
				$message = $e->getMessage();
				if ( empty( $message ) ) {
					$message = __( 'An error occurred while processing the payment. Please try again.', 'dintero-checkout-for-woocommerce' );
				}

				throw new Exception( $message, $e->getCode(), $e );
			}

			$result['order_id'] = $order->get_id();
			return $result;
		}

		/**
		 * Save the shipping line id from the WC session to the order.
		 *
		 * The value is set by Dintero_Checkout_Helper_Base::add_shipping() when a session request body is built.
		 *
		 * @param WC_Order $order The WC order.
		 * @return void
		 */
		private function save_shipping_line_id( $order ) {
			$shipping_line_id = WC()->session->get( 'dintero_shipping_line_id' );
			if ( empty( $shipping_line_id ) ) {
				return;
			}

			$order->update_meta_data( '_dintero_shipping_line_id', $shipping_line_id );
			$order->save();
		}

		/**
		 * Process an embedded payment method.
		 *
		 * @param WC_Order $order The WC order.
		 * @throws Exception If the merchant reference is not found in the session.
		 * @return array
		 */
		public function process_embedded_payment( $order ) {
			$reference = WC()->session->get( 'dintero_merchant_reference' );

			if ( empty( $reference ) ) {
				$session_id = WC()->session->get( 'dintero_checkout_session_id' );
				Dintero_Checkout_Logger::log( 'PROCESS PAYMENT EMBEDDED ERROR [reference]: Could not get a merchant reference from the session for order id: ' . $order->get_id() . ' session id: ' . $session_id );
				throw new Exception();
			}

			$this->maybe_release_session_reference( $reference, $order );

			$order->update_meta_data( '_dintero_merchant_reference', $reference );
			$order->save();

			return array(
				'result' => 'success',
			);
		}

		/**
		 * Take the session's merchant reference from earlier orders in the session, unless its Dintero session is paid.
		 *
		 * An earlier order keeps the reference when its payment never completed and the cart then changed.
		 *
		 * @param string   $reference The merchant reference from the WC session.
		 * @param WC_Order $order The order being placed.
		 * @throws Exception If the session is paid or its state cannot be checked, after resetting the session.
		 * @return void
		 */
		private function maybe_release_session_reference( $reference, $order ) {
			$other_order_ids = Dintero_Checkout_Order::get_other_order_ids_with_reference( $reference, $order );
			if ( empty( $other_order_ids ) ) {
				return;
			}

			$other_orders = array_filter( array_map( 'wc_get_order', $other_order_ids ) );
			$other_paid   = false;
			foreach ( $other_orders as $other_order ) {
				$other_paid = $other_paid || ! empty( $other_order->get_date_paid() ) || ! empty( $other_order->get_meta( '_dintero_transaction_id' ) );
			}

			// Only reached on a reference collision, so the extra request does not slow down an ordinary checkout.
			$session_id = WC()->session->get( 'dintero_checkout_session_id' );
			$session    = ( $other_paid || empty( $session_id ) ) ? null : Dintero()->api->get_session( $session_id, true );
			if ( $other_paid || ! is_array( $session ) || ! empty( $session['transaction_id'] ) ) {
				if ( $other_paid ) {
					$reason = 'that order has a payment';
				} else {
					$reason = is_array( $session ) ? "the session $session_id is paid" : "the session $session_id could not be checked";
				}
				Dintero_Checkout_Logger::log( "PROCESS PAYMENT EMBEDDED ERROR [reference]: The merchant reference $reference belongs to order id " . implode( ', ', $other_order_ids ) . " and $reason. Starting a new Dintero session for order id: {$order->get_id()}." );
				dintero_unset_sessions();
				WC()->session->reload_checkout = true;
				throw new Exception( __( 'The checkout was refreshed. Please check your order and try again.', 'dintero-checkout-for-woocommerce' ) );
			}

			foreach ( $other_orders as $other_order ) {
				$other_order->delete_meta_data( '_dintero_merchant_reference' );
				$other_order->save();
			}

			Dintero_Checkout_Logger::log( "PROCESS PAYMENT EMBEDDED [reference]: Moved the merchant reference $reference of the unpaid session $session_id from order id " . implode( ', ', $other_order_ids ) . " to order id {$order->get_id()}." );
		}

		/**
		 * Process a redirect payment.
		 *
		 * @param WC_Order $order The Woo Order.
		 * @return array
		 * @throws Exception If the API call fails.
		 */
		public function process_redirect_payment( $order ) {
			$previous_reference = strval( $order->get_meta( '_dintero_merchant_reference' ) );

			// Stored before the session is created, since the request sends the stored reference.
			Dintero_Checkout_Order::maybe_set_merchant_reference( $order );

			// An earlier attempt may already be paid while its callback is still pending, so do not let the customer pay twice.
			$is_same_reference = ! empty( $previous_reference ) && $previous_reference === $order->get_meta( '_dintero_merchant_reference' );
			if ( $is_same_reference && ! Dintero_Checkout_Subscription::is_change_payment_method() ) {
				$paid_redirect_url = $this->get_paid_transaction_redirect_url( $order );
				if ( ! empty( $paid_redirect_url ) ) {
					return array(
						'result'   => 'success',
						'redirect' => $paid_redirect_url,
						'order_id' => $order->get_id(),
					);
				}
			}

			if ( 0.0 === floatval( $order->get_total() ) ) {
				$session = Dintero()->api->create_payment_token( $order->get_id() );
			} else {
				$session = Dintero()->api->create_session( $order->get_id() );
			}

			// The line id was not yet in the session when process_payment() ran, since the session is created above.
			$this->save_shipping_line_id( $order );

			if ( is_wp_error( $session ) ) {
				Dintero_Checkout_Logger::log(
					sprintf(
						'[PROCESS_PAYMENT]: Failed to create redirect session for order id: %d code: %s message: %s',
						$order->get_id(),
						$session->get_error_code(),
						$session->get_error_message()
					)
				);

				throw new Exception();
			}

			// The order is the subscription here, and its return only accepts a transaction from this session.
			if ( Dintero_Checkout_Subscription::is_change_payment_method() ) {
				$order->update_meta_data( Dintero_Checkout_Subscription::CHANGE_PAYMENT_SESSION, $session['id'] );
			}

			$order->add_order_note( __( 'Customer redirected to Dintero payment page.', 'dintero-checkout-for-woocommerce' ) );
			$order->save();

			return array(
				'result'   => 'success',
				'redirect' => $session['url'],
				'order_id' => $order->get_id(),
			);
		}

		/**
		 * Get the return URL for a transaction that has already paid the order under its merchant reference.
		 *
		 * The return URL confirms the order the same way as when Dintero redirects the customer back.
		 *
		 * @param WC_Order $order The WC order.
		 * @return string The return URL, or an empty string if no paid transaction was found.
		 */
		private function get_paid_transaction_redirect_url( $order ) {
			$merchant_reference = strval( $order->get_meta( '_dintero_merchant_reference' ) );
			// Dintero returns 10 transactions by default and rejects a limit above 100.
			$transactions = Dintero()->api->get_transactions(
				array(
					'merchant_reference' => $merchant_reference,
					'limit'              => 100,
				),
				true
			);

			// Failing open keeps order-pay working when the lookup fails, as it did before the lookup existed.
			if ( is_wp_error( $transactions ) ) {
				Dintero_Checkout_Logger::log( "[PROCESS_PAYMENT]: Could not check for an earlier paid transaction for order id: {$order->get_id()}. Error: {$transactions->get_error_message()}" );
				return '';
			}

			foreach ( (array) $transactions as $transaction ) {
				if ( ! is_array( $transaction ) ) {
					continue;
				}

				$transaction_id = $transaction['id'] ?? '';
				if ( ! dintero_is_payable_transaction( $transaction ) || ! $this->is_transaction_for_this_payment( $order, $transaction ) || true !== dintero_verify_transaction_for_order( $order, $transaction, $transaction_id ) ) {
					continue;
				}

				Dintero_Checkout_Logger::log( "[PROCESS_PAYMENT]: Order id: {$order->get_id()} is already paid by transaction ID: $transaction_id. Confirming it instead of creating a new session." );
				return add_query_arg(
					array(
						'gateway'            => 'dintero',
						'merchant_reference' => $merchant_reference,
						'transaction_id'     => $transaction_id,
					),
					home_url()
				);
			}

			return '';
		}

		/**
		 * Whether a transaction matches the order's amount and currency, and was made after the order was created.
		 *
		 * Another store on the same Dintero account can use the same order number as merchant reference.
		 *
		 * @param WC_Order $order The WC order.
		 * @param array    $transaction The transaction from Dintero.
		 * @return bool
		 */
		private function is_transaction_for_this_payment( $order, $transaction ) {
			if ( intval( $transaction['amount'] ?? -1 ) !== Dintero_Checkout_Helper_Base::format_number( $order->get_total() ) ) {
				return false;
			}

			if ( strtoupper( strval( $transaction['currency'] ?? '' ) ) !== strtoupper( $order->get_currency() ) ) {
				return false;
			}

			// The margin allows for clock drift between the store and Dintero.
			$created_at    = strtotime( strval( $transaction['created_at'] ?? '' ) );
			$order_created = $order->get_date_created();
			return false !== $created_at && null !== $order_created && $created_at >= $order_created->getTimestamp() - 10 * MINUTE_IN_SECONDS;
		}

		/**
		 * Process the refund request.
		 *
		 * @param int    $order_id The WooCommerce order id.
		 * @param float  $amount The amount to refund.
		 * @param string $reason The reason for the refund.
		 * @return boolean|null|WP_Error
		 */
		public function process_refund( $order_id, $amount = null, $reason = '' ) {
			$order        = wc_get_order( $order_id );
			$capture_date = $order->get_meta( '_wc_dintero_captured' );

			if ( empty( $capture_date ) ) {
				return new WP_Error(
					'dintero_refund_not_supported',
					__(
						'Refunds are only possible for orders that have been completed. If you have an order that has not been completed and needs to be canceled, set the order status to "Canceled".',
						'dintero-checkout-for-woocommerce'
					)
				);

			}

			return Dintero()->order_management->refund_order( $order_id, $reason );
		}

		/**
		 * Maybe adds the billing org number to the address in an order.
		 *
		 * @param WC_Order $order The WooCommerce order.
		 * @return void
		 */
		public function add_billing_org_nr( $order ) {
			if ( $this->id === $order->get_payment_method() ) {
				$billing_org_nr = $order->get_meta( '_billing_org_nr', true );
				if ( $billing_org_nr ) {
					?>
					<p>
						<strong>
							<?php esc_html_e( 'Organization number:', 'dintero-checkout-for-woocommerce' ); ?>
						</strong>
						<?php echo esc_html( $billing_org_nr ); ?>
					</p>
					<?php
				}
			}
		}

		/**
		 * Maybe adds the shipping email to the address in an order.
		 *
		 * @param WC_Order $order The WooCommerce order.
		 * @return void
		 */
		public function add_shipping_email( $order ) {
			if ( $this->id === $order->get_payment_method() ) {
				$shipping_email = $order->get_meta( '_shipping_email', true );
				if ( $shipping_email ) {
					?>
					<p style="clear: both; flex-basis: 100%;">
						<strong>
							<?php esc_html_e( 'Email address:', 'dintero-checkout-for-woocommerce' ); ?>
						</strong>
						<?php echo esc_html( $shipping_email ); ?>
					</p>
					<?php
				}
			}
		}
	}
}
