<?php
/**
 * Masking of personal data and secrets in the plugin log.
 *
 * @package Dintero_Checkout/Logging
 */

namespace Krokedil\Dintero\Logging;

use KrokedilDinteroCheckoutDeps\Krokedil\WpApi\FieldMasker;
use KrokedilDinteroCheckoutDeps\Krokedil\WpApi\KeyMasker;
use KrokedilDinteroCheckoutDeps\Krokedil\WpApi\Masking;

defined( 'ABSPATH' ) || exit;

/**
 * What the plugin masks out of a log entry before it is written to the log or the database.
 *
 * The rules describe the Dintero payloads we know about. The key names are the safety net
 * for every other shape that reaches a log entry, including the stack trace.
 */
class LogMasking {
	/**
	 * The plugin slug passed to the krokedil_wp_api_mask_log_data filter.
	 */
	const SLUG = 'dintero-checkout-for-woocommerce';

	/**
	 * The address fields kept readable, since none of them identify a person on their own.
	 */
	const ADDRESS_KEPT = array( 'postal_code', 'postal_place', 'country' );

	/**
	 * Personal data key names masked wherever they appear, on top of the package defaults.
	 *
	 * @var string[]
	 */
	private static $personal_keys = array(
		'first_name',
		'last_name',
		'email',
		'phone',
		'address_line',
		'co_address',
		'business_name',
		'organization_number',
		'customer_ip',
	);

	/**
	 * Secret key names masked wherever they appear, even when the filter turns masking off.
	 *
	 * @var string[]
	 */
	private static $secret_keys = array(
		// PSP operation links carry an access_token that lets whoever holds one submit the payment.
		'href',
		// Hosted payment pages and invoices, each reachable by anyone holding the URL.
		'session_url',
		'invoiceurl',
		'invoice_url',
	);

	/**
	 * Keys the key name masking catches by substring but that hold nothing sensitive, restored
	 * after masking. '*' applies anywhere, any other entry only directly below that parent key.
	 *
	 * @var array<string, string[]>
	 */
	private static $kept_keys = array(
		'*'               => array( 'token_type', 'token_types' ),
		// A pickup point is a store, not the customer.
		'pick_up_address' => array( 'address_line', 'business_name' ),
	);

	/**
	 * The kept keys that may hold a list of scalars. Every other kept key must hold a scalar.
	 *
	 * @var string[]
	 */
	private static $kept_list_keys = array( 'token_types' );

	/**
	 * Whether the key names have been handed to the package.
	 *
	 * @var bool
	 */
	private static $registered = false;

	/**
	 * Widen the package key name masking with the names Dintero uses.
	 *
	 * @return void
	 */
	public static function register() {
		if ( self::$registered ) {
			return;
		}

		KeyMasker::add_keys( array_merge( self::$secret_keys, self::$personal_keys ) );
		self::$registered = true;
	}

	/**
	 * The rules for a log entry. They match at any depth, so the request and response bodies share them.
	 *
	 * @return array
	 */
	public static function fields() {
		return array(
			'billing_address'  => array( 'keep' => self::ADDRESS_KEPT ),
			'shipping_address' => array( 'keep' => self::ADDRESS_KEPT ),
			'customer'         => array( 'keep' => array() ),
		);
	}

	/**
	 * Mask a formatted log entry, or a plain log message.
	 *
	 * @param array|string $data The log entry.
	 * @return array|string The masked entry, only its secrets masked if masking is off, or the failure marker.
	 */
	public static function mask( $data ) {
		// A failure here costs the entry, it never lets an unmasked one through.
		try {
			return self::mask_auth_values( self::mask_entry( $data ) );
		} catch ( \Throwable $e ) {
			return array( 'error' => KeyMasker::FAILED );
		}
	}

	/**
	 * Mask an entry by key name and the field rules, or only its secrets if masking is off.
	 *
	 * @param array|string $data The log entry.
	 * @return array|string
	 */
	private static function mask_entry( $data ) {
		if ( ! Masking::is_enabled( self::SLUG ) ) {
			return self::mask_secrets( $data );
		}

		self::register();

		if ( ! is_array( $data ) ) {
			return KeyMasker::mask( $data );
		}

		// Restore from the allow listed entry, so only key name hits are undone, never an allow list.
		$fielded = FieldMasker::mask( $data, self::fields() );
		return self::restore_kept( KeyMasker::mask( $fielded ), $fielded );
	}

	/**
	 * Mask only the credentials and tokens, for when the filter has turned masking off.
	 *
	 * @param array|string $data The log entry.
	 * @return array|string
	 */
	private static function mask_secrets( $data ) {
		// Flag first, so a failure below can never leave the dropped personal data keys marked as registered.
		self::$registered = false;
		KeyMasker::reset_keys();
		KeyMasker::add_keys( self::$secret_keys );

		// Nothing is field masked here, so the kept keys come back from the entry as it was logged.
		return self::restore_kept( KeyMasker::mask( $data ), $data );
	}

	/**
	 * Mask a Basic or Bearer credential anywhere inside a string, at any depth of the entry.
	 *
	 * @param mixed $data The masked entry.
	 * @return mixed
	 */
	private static function mask_auth_values( $data ) {
		if ( is_array( $data ) ) {
			return array_map( array( self::class, 'mask_auth_values' ), $data );
		}

		if ( ! is_string( $data ) ) {
			return $data;
		}

		// The package only catches a string that starts with the scheme. 16+ characters keeps "Basic settings".
		$masked = preg_replace( '/\b(Basic|Bearer)\s+[A-Za-z0-9._~+\/=-]{16,}/i', '$1 ' . KeyMasker::REDACTED, $data );
		return null === $masked ? KeyMasker::REDACTED : $masked;
	}

	/**
	 * Put back the values of the kept keys, walking the masked entry and the one before key name masking side by side.
	 *
	 * @param mixed  $masked   The masked node.
	 * @param mixed  $original The same node before key name masking.
	 * @param string $parent   The key the node sits under, lowercased.
	 * @return mixed
	 */
	private static function restore_kept( $masked, $original, $parent = '' ) {
		if ( ! is_array( $masked ) || ! is_array( $original ) ) {
			return $masked;
		}

		foreach ( $masked as $key => $value ) {
			if ( ! array_key_exists( $key, $original ) ) {
				continue;
			}

			// A list entry has no name of its own, so it sits under the list's parent.
			$name = is_int( $key ) ? $parent : strtolower( (string) $key );

			// The value shape checks still apply, so a kept key holding a token stays masked.
			if ( ! is_int( $key ) && self::is_kept( $name, $parent ) && self::is_plain( $original[ $key ], $name ) ) {
				$masked[ $key ] = KeyMasker::mask( $original[ $key ] );
				continue;
			}

			$masked[ $key ] = self::restore_kept( $value, $original[ $key ], $name );
		}

		return $masked;
	}

	/**
	 * Whether a key is one of the kept keys where it sits.
	 *
	 * @param string $name   The key, lowercased.
	 * @param string $parent The parent key, lowercased.
	 * @return bool
	 */
	private static function is_kept( $name, $parent ) {
		return in_array( $name, self::$kept_keys['*'], true ) || in_array( $name, self::$kept_keys[ $parent ] ?? array(), true );
	}

	/**
	 * Whether a value has the shape a kept key is restored with: a scalar, or a list of scalars for the list keys.
	 *
	 * @param mixed  $value The value before key name masking.
	 * @param string $name  The key, lowercased.
	 * @return bool
	 */
	private static function is_plain( $value, $name ) {
		if ( is_array( $value ) ) {
			return in_array( $name, self::$kept_list_keys, true ) && count( array_filter( $value, 'is_scalar' ) ) === count( $value );
		}

		return is_scalar( $value ) || null === $value;
	}
}
